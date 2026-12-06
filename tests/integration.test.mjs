import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DeltaCliClient } from '../lib/delta-cli.mjs'
import { saveCheckoutPolicy } from '../lib/project-policy.mjs'

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(TESTS_DIR, '..')
const MOCK_DELTA = path.join(TESTS_DIR, 'mock-delta.mjs')
const MCP_SERVER = path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs')
const HOOK_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'hook.mjs')

function createMcpClient(env) {
  const child = spawn(process.execPath, [MCP_SERVER], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let buffer = ''
  let nextId = 1
  const pending = new Map()

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      const entry = pending.get(msg.id)
      if (entry) {
        pending.delete(msg.id)
        if (msg.error) entry.reject(new Error(msg.error.message))
        else entry.resolve(msg.result)
      }
    }
  })

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  const callTool = async (name, args = {}) => {
    const res = await request('tools/call', { name, arguments: args })
    const text = res.content?.[0]?.text ?? ''
    if (res.isError) throw new Error(text)
    return JSON.parse(text)
  }

  const close = () =>
    new Promise((resolve) => {
      child.once('close', () => resolve())
      child.stdin.end()
    })

  return { child, request, callTool, close }
}

function runHook(payload, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => (stdout += c.toString('utf8')))
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')))
    child.on('error', reject)
    child.on('close', (code) => {
      assert.equal(code, 0, `hook exited ${code}: ${stderr}`)
      resolve(JSON.parse(stdout.trim()))
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

async function waitFor(predicate, timeoutMs = 4000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await predicate()
    if (value) return value
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error('Timed out waiting for condition')
}

test('DeltaCliClient skips git-delta on PATH and finds Zed Delta CLI', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delta-agy-discover-'))
  try {
    const bin1 = path.join(dir, 'bin1')
    const bin2 = path.join(dir, 'bin2')
    await mkdir(bin1)
    await mkdir(bin2)

    // Fake git-delta pager that rejects `--json`.
    const fakeGitDelta = path.join(bin1, 'delta')
    await writeFile(fakeGitDelta, '#!/bin/sh\necho "error: unexpected argument --json" >&2\nexit 2\n', 'utf8')
    await chmod(fakeGitDelta, 0o755)

    // Real mock Delta wrapper in bin2.
    const realDelta = path.join(bin2, 'delta')
    await writeFile(realDelta, `#!/bin/sh\nexec "${process.execPath}" "${MOCK_DELTA}" "$@"\n`, 'utf8')
    await chmod(realDelta, 0o755)

    const prevPath = process.env.PATH
    const prevOverride = process.env.DELTA_CLI_PATH
    const prevState = process.env.MOCK_DELTA_STATE
    try {
      delete process.env.DELTA_CLI_PATH
      process.env.PATH = `${bin1}${path.delimiter}${bin2}${path.delimiter}${prevPath}`
      process.env.MOCK_DELTA_STATE = path.join(dir, 'state.json')
      const client = new DeltaCliClient()
      const resolved = await client.resolve()
      assert.equal(resolved, realDelta)
    } finally {
      process.env.PATH = prevPath
      if (prevOverride === undefined) delete process.env.DELTA_CLI_PATH
      else process.env.DELTA_CLI_PATH = prevOverride
      if (prevState === undefined) delete process.env.MOCK_DELTA_STATE
      else process.env.MOCK_DELTA_STATE = prevState
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('End-to-end: auto-sync, Agent Blame capture, remote comments, supersession, share, join, subagent, and conflict recovery', async () => {
  await chmod(MOCK_DELTA, 0o755)
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'delta-agy-e2e-'))
  const repo = path.join(tmp, 'repo')
  const dataDir = path.join(tmp, 'plugin-data')
  const stateFile = path.join(tmp, 'mock-delta-state.json')
  const watchEventsFile = path.join(tmp, 'watch-events.jsonl')
  const transcriptDir = path.join(tmp, 'transcripts')
  const transcriptPath = path.join(transcriptDir, 'transcript.jsonl')
  const transcriptFullPath = path.join(transcriptDir, 'transcript_full.jsonl')

  await mkdir(repo, { recursive: true })
  await mkdir(transcriptDir, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/demo.git'], { cwd: repo })
  const codeFile = path.join(repo, 'app.js')
  await writeFile(codeFile, 'export const version = 1\n', 'utf8')
  await saveCheckoutPolicy(repo, 'private', 'org_team')

  const env = {
    PLUGIN_ROOT,
    PLUGIN_DATA: dataDir,
    DELTA_CLI_PATH: MOCK_DELTA,
    MOCK_DELTA_STATE: stateFile,
    MOCK_DELTA_WATCH_EVENTS: watchEventsFile,
  }

  const mcp = createMcpClient(env)
  try {
    // 1. Initialize MCP server and check tools list.
    const init = await mcp.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    assert.equal(init.serverInfo.name, 'delta-sync')
    const listed = await mcp.request('tools/list')
    assert.ok(listed.tools.some((t) => t.name === 'delta_share'))
    assert.ok(listed.tools.some((t) => t.name === 'delta_join'))

    // 2. Run SessionStart hook -> activates automatic private sync + worktree mount + watch.
    const convId = 'conv-main-001'
    const baseHook = {
      conversationId: convId,
      cwd: repo,
      workspacePaths: [repo],
      transcriptPath,
      artifactDirectoryPath: tmp,
      modelName: 'gemini-pro',
    }
    await runHook({ ...baseHook, hookEventName: 'SessionStart' }, env)

    const st1 = await mcp.callTool('delta_status', { conversationId: convId, cwd: repo })
    assert.equal(st1.syncing, true)
    assert.equal(st1.agentBlameSupported, true)
    assert.equal(st1.agentBlame.supported, true)
    assert.equal(st1.agentBlame.active, true)
    assert.equal(st1.agentBlame.lastError, null)
    assert.equal(st1.contractVersion, 13)
    assert.ok(st1.threadId)

    // 3. Turn 1: PreInvocation -> PreToolUse(edit_file) -> disk edit -> PostToolUse(edit_file) -> PostInvocation -> Stop.
    await runHook(
      { ...baseHook, hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 1, lastUserInput: '<USER_REQUEST>\nBump version to 2\n</USER_REQUEST>' },
      env,
    )

    const preDecision = await runHook(
      {
        ...baseHook,
        hookEventName: 'PreToolUse',
        stepIdx: 2,
        toolCall: { id: 'tool_edit_1', name: 'edit_file', args: { Path: codeFile, Target: '1', Replacement: '2' } },
      },
      env,
    )
    assert.equal(preDecision.decision, 'allow')

    // Simulate Antigravity writing the edit to disk and recording transcript_full.jsonl.
    await writeFile(codeFile, 'export const version = 2\n', 'utf8')
    await writeFile(
      transcriptFullPath,
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nBump version to 2\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', thinking: 'Bumping version constant.' }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Edited app.js' }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Updated version to 2.' }),
      ].join('\n') + '\n',
      'utf8',
    )

    await runHook(
      {
        ...baseHook,
        hookEventName: 'PostToolUse',
        stepIdx: 2,
        error: '',
        toolCall: { id: 'tool_edit_1', name: 'edit_file', args: { Path: codeFile } },
      },
      env,
    )
    await runHook({ ...baseHook, hookEventName: 'PostInvocation', invocationNum: 1, initialNumSteps: 4 }, env)
    await runHook({ ...baseHook, hookEventName: 'Stop', executionNum: 0, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false }, env)

    // Verify Agent Blame captures + appended ACP v2 updates!
    const mockState = await waitFor(async () => {
      const s = JSON.parse(await readFile(stateFile, 'utf8'))
      return s.captures.length >= 2 && s.appends.some((a) => a.update?.sessionUpdate === 'state_update' && a.update?.state === 'idle')
        ? s
        : null
    })

    const blameStart = mockState.captures.find((c) => c.action === 'start' && c.toolCallId === 'tool_edit_1')
    const blameStop = mockState.captures.find((c) => c.action === 'stop' && c.toolCallId === 'tool_edit_1')
    assert.ok(blameStart, 'Agent Blame thread capture start must run')
    assert.ok(blameStop, 'Agent Blame thread capture stop must run')
    assert.ok(blameStop.at >= blameStart.at)

    const stAfterEdit = await mcp.callTool('delta_status', { conversationId: convId, cwd: repo })
    assert.ok(stAfterEdit.agentBlame.succeeded >= 2)
    assert.equal(stAfterEdit.agentBlame.failed, 0)
    assert.equal(stAfterEdit.agentBlame.lastError, null)

    const diffRecord = mockState.appends.find(
      (a) => a.update?.sessionUpdate === 'tool_call_update' && a.update?.status === 'completed',
    )
    assert.ok(diffRecord, 'Completed edit_file tool record must be appended')
    assert.equal(diffRecord.update.content[0].type, 'diff')
    assert.match(diffRecord.update.content[0].patch.text, /-export const version = 1\n\+export const version = 2/)

    // 4. Stream a remote teammate message + inline comment over `thread watch` -> injected on next PreInvocation.
    await appendFile(
      watchEventsFile,
      [
        JSON.stringify({
          type: 'item',
          item: {
            id: 'remote_msg_1',
            kind: 'user_message',
            after_id: null,
            turn_id: 'rt1',
            author: { user_id: 'u_bo', name: 'Bo' },
            created_at: Date.now(),
            open: false,
            content: { text: 'Also export minor version please!' },
          },
        }),
        JSON.stringify({
          type: 'comment',
          comment: {
            id: 'remote_c_1',
            chain: 'remote_c_1',
            after_id: null,
            delivered_with: 'remote_msg_1',
            routed_to: null,
            author: { user_id: 'u_bo', name: 'Bo' },
            co_authors: [],
            agent: false,
            created_at: Date.now(),
            text: 'Keep this exported as const',
            target: {
              kind: 'file',
              worktree: null,
              path: 'app.js',
              view: 'diff',
              selected: 'version = 2',
              regions: [{ first_line: 1, last_line: 1, status: 'added', text: 'export const version = 2' }],
            },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    // Allow watch poll to ingest frames.
    await new Promise((r) => setTimeout(r, 150))

    const preTurn2 = await runHook(
      { ...baseHook, hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 5, lastUserInput: '<USER_REQUEST>\nApply Bo feedback\n</USER_REQUEST>' },
      env,
    )
    assert.ok(Array.isArray(preTurn2.injectSteps) && preTurn2.injectSteps.length >= 2)
    assert.ok(preTurn2.injectSteps.some((s) => s.systemMessage?.systemMessage?.includes('Also export minor version please!')))
    assert.ok(preTurn2.injectSteps.some((s) => s.systemMessage?.systemMessage?.includes('Keep this exported as const')))

    // 5. Simulate teammate taking over turn 2 (`producer.turn: superseded`) -> next PreToolUse denies & PreInvocation terminates!
    const runningTurnSeq = await waitFor(async () => {
      const s = JSON.parse(await readFile(stateFile, 'utf8'))
      const starts = s.appends.filter((a) => a.update?.sessionUpdate === 'state_update' && a.update?.state === 'running')
      return starts.length >= 2 ? starts.at(-1).turnSequence : null
    })
    await appendFile(
      watchEventsFile,
      `${JSON.stringify({ type: 'producer.turn', sequence: runningTurnSeq, status: 'superseded' })}\n`,
      'utf8',
    )
    await new Promise((r) => setTimeout(r, 200))

    const blockedTool = await runHook(
      { ...baseHook, hookEventName: 'PreToolUse', stepIdx: 6, toolCall: { id: 'tool_blocked', name: 'run_command', args: { CommandLine: 'echo hi' } } },
      env,
    )
    assert.equal(blockedTool.decision, 'deny')
    assert.match(blockedTool.reason, /superseded/i)

    const terminated = await runHook({ ...baseHook, hookEventName: 'PreInvocation', invocationNum: 1, initialNumSteps: 6 }, env)
    assert.equal(terminated.terminationBehavior, 'terminate')

    // 6. Share -> Unshare -> Subagent child -> Offline conflict resolution -> Join handoff -> Pause.
    const shared = await mcp.callTool('delta_share', { conversationId: convId, cwd: repo, audience: 'organization' })
    assert.equal(shared.visibility, 'organization')
    assert.match(shared.url, /^https:\/\/delta\.dev\/join\//)

    const unshared = await mcp.callTool('delta_unshare', { conversationId: convId, cwd: repo })
    assert.equal(unshared.visibility, 'private')

    // Subagent spawn tracked via invoke_subagent PostToolUse -> child conversation creates Delta child thread.
    const childConvId = '11111111-2222-3333-4444-555555555555'
    await appendFile(
      transcriptFullPath,
      `${JSON.stringify({ step_index: 9, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${childConvId}"}` })}\n`,
      'utf8',
    )
    await runHook(
      {
        ...baseHook,
        hookEventName: 'PostToolUse',
        stepIdx: 9,
        error: '',
        toolCall: { id: 'tool_sub_1', name: 'invoke_subagent', args: { Role: 'Code Reviewer', Workspace: 'inherit' } },
      },
      env,
    )
    await runHook({ ...baseHook, conversationId: childConvId, hookEventName: 'SessionStart' }, env)
    await runHook(
      { ...baseHook, conversationId: childConvId, hookEventName: 'PreInvocation', lastUserInput: '<USER_REQUEST>\nReview app.js\n</USER_REQUEST>' },
      env,
    )
    await runHook({ ...baseHook, conversationId: childConvId, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', fullyIdle: true }, env)

    const stateAfterChild = JSON.parse(await readFile(stateFile, 'utf8'))
    const childThread = Object.values(stateAfterChild.threads).find((t) => t.parent === shared.threadId)
    assert.ok(childThread, 'Subagent should create a Delta child thread under parent')
    const childPrompt = stateAfterChild.appends.find(
      (a) => a.threadId === childThread.thread_id && a.update?.sessionUpdate === 'user_message',
    )
    assert.equal(childPrompt.update._meta.delta.sender.external_id, convId)

    // Offline conflict recovery (Fork & Restore).
    stateAfterChild.reloadRequiredThreads.push(shared.threadId)
    await writeFile(stateFile, JSON.stringify(stateAfterChild, null, 2), 'utf8')
    const resolved = await mcp.callTool('delta_resolve_conflict', { conversationId: convId, cwd: repo, action: 'fork' })
    assert.equal(resolved.status, 'resolved')
    assert.equal(resolved.forkedThreadId, `${shared.threadId}_fork`)

    // Join handoff in a separate conversation -> new SessionStart in mounted directory claims it automatically!
    const joinerConv = 'conv-join-caller'
    const joinResult = await mcp.callTool('delta_join', { conversationId: joinerConv, cwd: tmp, locator: shared.url })
    assert.equal(joinResult.status, 'mounted_for_handoff')
    assert.ok(joinResult.directory)

    const freshJoinedConv = 'conv-joined-fresh'
    const claimed = await runHook(
      {
        conversationId: freshJoinedConv,
        cwd: joinResult.directory,
        workspacePaths: [joinResult.directory],
        transcriptPath: path.join(transcriptDir, 'joined.jsonl'),
        hookEventName: 'SessionStart',
      },
      env,
    )
    assert.ok(claimed.injectSteps?.some((s) => s.systemMessage?.systemMessage?.includes(`Joined shared thread ${shared.threadId}`)))

    // Pause main session.
    const paused = await mcp.callTool('delta_pause', { conversationId: convId, cwd: repo })
    assert.equal(paused.status, 'paused')
  } finally {
    await mcp.close()
    await rm(tmp, { recursive: true, force: true })
  }
})
