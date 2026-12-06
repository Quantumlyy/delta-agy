#!/usr/bin/env node
/**
 * Stateful mock Delta CLI binary (contract v8..13) for end-to-end integration tests.
 * Persists state to `MOCK_DELTA_STATE` JSON file and supports streaming watch events
 * pushed via `MOCK_DELTA_WATCH_EVENTS` JSONL file.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const stateFile = process.env.MOCK_DELTA_STATE
if (!stateFile) {
  process.stderr.write('MOCK_DELTA_STATE env var required\n')
  process.exit(2)
}

const lockDir = `${stateFile}.lock`
const sleepBuf = new Int32Array(new SharedArrayBuffer(4))

function withLock(fn) {
  mkdirSync(path.dirname(stateFile), { recursive: true })
  const deadline = Date.now() + 10_000
  while (true) {
    try {
      mkdirSync(lockDir)
      break
    } catch {
      if (Date.now() > deadline) throw new Error('mock-delta lock timeout')
      Atomics.wait(sleepBuf, 0, 0, 5)
    }
  }
  try {
    return fn()
  } finally {
    try {
      rmdirSync(lockDir)
    } catch {}
  }
}

function loadState() {
  if (!existsSync(stateFile)) {
    return {
      contractMin: 8,
      contractMax: 13,
      authStatus: 'signed_in',
      login: 'ada',
      orgs: [
        { id: 'org_team', name: 'Acme Team', current: true, personal: false },
        { id: 'org_personal', name: "ada's Organization", current: false, personal: true },
      ],
      threads: {},
      worktrees: {},
      captures: [],
      appends: [],
      mounts: [],
      reloadRequiredThreads: [],
    }
  }
  return JSON.parse(readFileSync(stateFile, 'utf8'))
}

function saveState(state) {
  mkdirSync(path.dirname(stateFile), { recursive: true })
  const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  renameSync(tmp, stateFile)
}

function mutateState(fn) {
  return withLock(() => {
    const s = loadState()
    const res = fn(s)
    saveState(s)
    return res
  })
}

function flagValue(args, name) {
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}

function main() {
const rawArgs = process.argv.slice(2)
const args = rawArgs.filter((a) => a !== '--json')
const [group, sub, ...rest] = args

function out(obj, exitCode = 0) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
  process.exit(exitCode)
}

if (group === 'thread' && sub === 'contract') {
  const s = loadState()
  out({ operation: 'contract', min: s.contractMin, max: s.contractMax })
}

if (group === 'auth' && sub === 'status') {
  const s = loadState()
  if (s.authStatus === 'signed_in') {
    out({ status: 'signed_in', account: { login: s.login } })
  }
  out({ status: s.authStatus }, 1)
}

if (group === 'auth' && sub === 'login') {
  out({
    status: 'pending',
    login_id: 'login_1',
    url: 'https://delta.dev/auth/login_1',
    expires_at: new Date(Date.now() + 600_000).toISOString(),
  })
}

if (group === 'org') {
  const s = loadState()
  if (sub === 'list') out({ organizations: s.orgs })
  if (sub === 'create') {
    const name = rest.filter((a) => a !== '--')[0]
    const org = { id: `org_${Object.keys(s.orgs).length + 1}`, name, current: false, personal: false }
    s.orgs.push(org)
    saveState(s)
    out({ operation: 'created', organization: org })
  }
  if (sub === 'invite') {
    const dash = rest.indexOf('--')
    const emails = dash >= 0 ? rest.slice(dash + 1) : rest
    out({
      operation: 'invited',
      results: emails.map((email) => ({ status: 'invited', email })),
    })
  }
  if (sub === 'current') {
    const cur = s.orgs.find((o) => o.current) ?? s.orgs[0]
    process.stdout.write(`${cur.name} (${cur.id})\n`)
    process.exit(0)
  }
  if (sub === 'switch') {
    const id = rest.filter((a) => a !== '--')[0]
    for (const o of s.orgs) o.current = o.id === id
    saveState(s)
    process.stdout.write(`Switched to ${id}\n`)
    process.exit(0)
  }
}

if (group === 'worktree') {
  const s = loadState()
  if (sub === 'list') {
    out({
      operation: 'listed',
      worktrees: Object.values(s.worktrees),
      managed_checkouts: [],
    })
  }
  if (sub === 'create') {
    const dir = rest[0]
    const id = mutateState((s) => {
      const nextId = `wt_${Object.keys(s.worktrees).length + 1}`
      s.worktrees[nextId] = {
        worktree_id: nextId,
        reference: nextId,
        repository: path.basename(dir),
        timeline: 'main',
        directories: [{ directory: dir, state: 'mounted', owners: [] }],
      }
      return nextId
    })
    out({ operation: 'created', worktree_id: id, reference: id })
  }
  if (sub === 'attach') {
    const ref = rest[0]
    const threadId = flagValue(rest, '--thread')
    mutateState((s) => {
      const t = s.threads[threadId]
      if (t && !t.worktrees.includes(ref)) t.worktrees.push(ref)
    })
    out({ operation: 'attached', reference: `${ref}#t=main`, thread_id: threadId })
  }
  if (sub === 'mount') {
    const ref = rest[0]
    const dir = rest[1]
    mutateState((s) => {
      s.mounts.push({ kind: 'worktree', ref, dir, pid: process.pid })
    })
    process.stdout.write(`${JSON.stringify({ operation: 'mounted', reference: ref, directory: dir })}\n`)
    process.on('SIGTERM', () => process.exit(0))
    process.on('SIGINT', () => process.exit(0))
    setInterval(() => {}, 60_000)
    return
  }
}

if (group === 'thread') {
  const s = loadState()

  if (sub === 'create') {
    const source = flagValue(rest, '--source')
    const externalId = flagValue(rest, '--external-id')
    const parent = flagValue(rest, '--parent')
    const org = flagValue(rest, '--organization')
    const visibility = flagValue(rest, '--visibility')
    const name = flagValue(rest, '--name')

    const res = mutateState((s) => {
      const existing = Object.values(s.threads).find(
        (t) => t.producer?.source === source && t.producer?.external_id === externalId,
      )
      if (existing) {
        return { operation: 'created', thread_id: existing.thread_id, created: false, ...(existing.reference ? { reference: existing.reference } : {}) }
      }
      const threadId = parent ? `child_${Object.keys(s.threads).length + 1}` : `thread_${Object.keys(s.threads).length + 1}`
      const reference = parent ? `${parent}#s=${threadId}` : undefined
      s.threads[threadId] = {
        thread_id: threadId,
        reference,
        parent: parent ?? null,
        title: name ?? null,
        url: org ? `https://delta.dev/join/${threadId}` : null,
        visibility: visibility ?? null,
        organization: org ?? null,
        access: { state: org ? 'granted' : 'local_only', is_owner: org ? true : null },
        upload: org ? { state: 'uploaded', organization_id: org, error: null } : null,
        worktrees: [],
        producer: { source, external_id: externalId, actor_id: 'actor_local', next_sequence: 1, turn: null },
        records: [],
      }
      return { operation: 'created', thread_id: threadId, created: true, ...(reference ? { reference } : {}) }
    })
    out(res)
  }

  if (sub === 'share') {
    const threadId = rest[0]
    const res = mutateState((s) => {
      const t = s.threads[threadId]
      if (!t) return { err: { error: { code: 'invalid_reference', message: 'unknown thread', retryable: false } } }
      t.url = `https://delta.dev/join/${threadId}`
      t.visibility = 'organization'
      t.access = { state: 'granted', is_owner: true }
      t.upload = { state: 'uploaded', organization_id: t.organization, error: null }
      return { ok: { operation: 'shared', thread_id: threadId, share_id: threadId, url: t.url } }
    })
    if (res.err) out(res.err, 1)
    out(res.ok)
  }

  if (sub === 'unshare') {
    const threadId = rest[0]
    mutateState((s) => {
      s.threads[threadId].visibility = 'private'
    })
    out({ operation: 'unshared', thread_id: threadId, visibility: 'private' })
  }

  if (sub === 'invite') {
    const threadId = rest[0]
    const dash = rest.indexOf('--')
    const emails = dash >= 0 ? rest.slice(dash + 1) : rest.slice(1)
    const url = mutateState((s) => {
      const t = s.threads[threadId]
      t.url = t.url || `https://delta.dev/join/${threadId}`
      t.visibility = t.visibility || 'private'
      t.access = { state: 'granted', is_owner: true }
      return t.url
    })
    out({
      operation: 'invited',
      thread_id: threadId,
      url,
      results: emails.map((email) => ({ status: 'invited', email })),
    })
  }

  if (sub === 'status') {
    const locator = rest[0]
    const source = flagValue(rest, '--source')
    const externalId = flagValue(rest, '--external-id')
    const threadId = locator.replace(/^https:\/\/delta\.dev\/join\//, '').split('#')[0]
    const t = s.threads[threadId]
    if (!t) out({ error: { code: 'not_visible', message: 'thread not found', retryable: false } }, 1)
    const items = t.worktrees.map((ref) => {
      const baseRef = ref.split('#')[0]
      const wt = s.worktrees[baseRef]
      return {
        reference: `${baseRef}#t=main`,
        checkouts: (wt?.directories ?? []).map((d) => ({
          directory: d.directory,
          state: 'attached',
          active: true,
        })),
      }
    })
    const producer =
      t.producer?.source === source && t.producer?.external_id === externalId
        ? t.producer
        : { source, external_id: externalId, actor_id: 'actor_join', next_sequence: 1, turn: null }
    out({
      operation: 'status',
      thread_id: t.thread_id,
      title: t.title,
      url: t.url,
      visibility: t.visibility,
      upload: t.upload,
      access: t.access,
      worktrees: { status: 'available', items },
      producer,
    })
  }

  if (sub === 'capture') {
    const action = rest[0]
    const ref = rest[1]
    const externalId = flagValue(rest, '--external-id')
    const toolCallId = flagValue(rest, '--tool-call-id')
    const at = Number(flagValue(rest, action === 'start' ? '--started-at' : '--ended-at'))
    mutateState((s) => {
      s.captures.push({ action, ref, externalId, toolCallId, at })
    })
    out({ operation: 'captured', action, tool_call_id: toolCallId })
  }

  if (sub === 'append') {
    const ref = rest[0]
    const threadId = ref.includes('#s=') ? ref.split('#s=')[1] : ref.replace(/^https:\/\/delta\.dev\/join\//, '')
    const externalId = flagValue(rest, '--external-id')
    const stdin = readFileSync(0, 'utf8')
    const res = mutateState((s) => {
      const t = s.threads[threadId]
      if (!t) return { err: { error: { code: 'invalid_reference', message: `unknown thread ${threadId}`, retryable: false } } }
      if (s.reloadRequiredThreads.includes(threadId)) {
        return {
          err: {
            error: {
              code: 'reload_required',
              reason: 'offline_conflict',
              message: 'server rejected offline changes',
              retryable: false,
            },
          },
        }
      }
      const lines = stdin.trim() ? stdin.trim().split('\n') : []
      const receipts = []
      for (const line of lines) {
        const rec = JSON.parse(line)
        const dup = rec.sequence < t.producer.next_sequence
        if (!dup) {
          t.records.push(rec)
          t.producer.next_sequence = rec.sequence + 1
        }
        s.appends.push({ threadId, externalId, sequence: rec.sequence, turnSequence: rec.turnSequence ?? null, update: rec.update })
        receipts.push({
          operation: 'appended',
          thread_id: t.thread_id,
          sequence: rec.sequence,
          next_sequence: Math.max(t.producer.next_sequence, rec.sequence + 1),
          duplicate: dup,
          disposition: dup ? 'duplicate' : 'recorded',
          turn_sequence: rec.turnSequence ?? null,
          version: `v${rec.sequence}`,
        })
      }
      return { receipts }
    })
    if (res.err) out(res.err, 1)
    for (const receipt of res.receipts) process.stdout.write(`${JSON.stringify(receipt)}\n`)
    process.exit(0)
  }

  if (sub === 'fork') {
    const threadId = rest[0]
    const forkedId = mutateState((s) => {
      const id = `${threadId}_fork`
      s.threads[id] = { ...s.threads[threadId], thread_id: id }
      return id
    })
    out({ thread_id: forkedId })
  }

  if (sub === 'discard') {
    const threadId = rest[0]
    mutateState((s) => {
      s.reloadRequiredThreads = s.reloadRequiredThreads.filter((id) => id !== threadId)
    })
    out({ operation: 'discarded', thread_id: threadId })
  }

  if (sub === 'mount') {
    const locator = rest[0]
    const owner = flagValue(rest, '--owner')
    const threadId = locator.replace(/^https:\/\/delta\.dev\/join\//, '').split('#')[0]
    const mountRoot = path.join(path.dirname(stateFile), `mount-${threadId}-${owner}`)
    const wtDir = path.join(mountRoot, 'repo')
    mkdirSync(wtDir, { recursive: true })
    const baseRef = mutateState((s) => {
      const t = s.threads[threadId]
      const wtRef = t?.worktrees?.[0] || 'wt_joined'
      const ref = wtRef.split('#')[0]
      s.worktrees[ref] = s.worktrees[ref] || {
        worktree_id: ref,
        reference: ref,
        repository: 'repo',
        timeline: 'main',
        directories: [],
      }
      s.worktrees[ref].directories.push({ directory: wtDir, state: 'mounted', owners: [owner] })
      if (t && !t.worktrees.length) t.worktrees.push(ref)
      return ref
    })
    process.stdout.write(
      `${JSON.stringify({
        operation: 'mounted',
        thread_id: threadId,
        owner,
        directory: mountRoot,
        worktrees: [{ reference: `${baseRef}#t=main`, name: 'repo', directory: wtDir, state: 'mounted' }],
      })}\n`,
    )
    process.on('SIGTERM', () => process.exit(0))
    process.on('SIGINT', () => process.exit(0))
    setInterval(() => {}, 60_000)
    return
  }

  if (sub === 'watch') {
    const ref = rest[0]
    const source = flagValue(rest, '--source')
    const externalId = flagValue(rest, '--external-id')
    const threadId = ref.replace(/^https:\/\/delta\.dev\/join\//, '').split('#')[0]
    const t = s.threads[threadId]
    process.stdout.write(
      `${JSON.stringify({
        type: 'ready',
        thread_id: threadId,
        producer: source && externalId
          ? { source, external_id: externalId, actor_id: 'actor_local', next_sequence: t?.producer?.next_sequence ?? 1, turn: null }
          : null,
      })}\n`,
    )
    process.stdout.write(`${JSON.stringify({ type: 'live' })}\n`)

    // Stream any scripted watch events written to MOCK_DELTA_WATCH_EVENTS.
    const eventsFile = process.env.MOCK_DELTA_WATCH_EVENTS
    let sentLines = 0
    const poll = setInterval(() => {
      if (!eventsFile || !existsSync(eventsFile)) return
      const lines = readFileSync(eventsFile, 'utf8').split('\n').filter((l) => l.trim())
      while (sentLines < lines.length) {
        process.stdout.write(`${lines[sentLines++]}\n`)
      }
    }, 30)

    process.on('SIGTERM', () => {
      clearInterval(poll)
      process.exit(0)
    })
    process.on('SIGINT', () => {
      clearInterval(poll)
      process.exit(0)
    })
    return
  }

  if (sub === 'show') {
    process.stdout.write('1. Ada: Please inspect this change.\n')
    process.exit(0)
  }
}

if (group === 'update') {
  out({
    schema_version: 1,
    status: 'up_to_date',
    can_install: false,
    current_version: '0.25.0',
    latest_version: '0.25.0',
    channel: 'stable',
    message: 'Delta 0.25.0 is up to date.',
  })
}

process.stderr.write(`mock-delta: unhandled args ${rawArgs.join(' ')}\n`)
process.exit(1)
}

main()
