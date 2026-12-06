/**
 * Atomic JSON persistence for session bindings, subagent child bindings,
 * join handoffs, and hook-to-MCP conversation context correlation.
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isJsonObject } from './json.mjs'
import { samePath, safeFileName } from './paths.mjs'

export const HANDOFF_EXPIRY_MS = 10 * 60_000

async function writeJsonAtomic(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, filePath)
}

async function readJsonOrUndefined(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    return isJsonObject(parsed) ? parsed : undefined
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/** Validate saved sequence & execution invariants before mutating a binding. */
export function restoreBinding(previous) {
  const binding = structuredClone(previous)
  const validSeq = (seq) => Number.isSafeInteger(seq) && seq > 0 && seq < binding.next
  if (!Number.isSafeInteger(binding.next) || binding.next < 1) {
    throw new Error('Invalid saved next sequence; preserve the outbox and producer state')
  }
  if (!Number.isSafeInteger(binding.acknowledged) || binding.acknowledged < 0 || binding.acknowledged >= binding.next) {
    throw new Error('Invalid saved acknowledged sequence; preserve the outbox and producer state')
  }
  if (binding.lastTurnSequence !== undefined && !validSeq(binding.lastTurnSequence)) {
    throw new Error('Invalid saved turn sequence; preserve the outbox and producer state')
  }
  const exec = binding.execution
  if (
    exec &&
    (!validSeq(exec.sequence) ||
      (exec.turnId !== undefined && (typeof exec.turnId !== 'string' || !exec.turnId)) ||
      (exec.endSequence !== undefined && (!validSeq(exec.endSequence) || exec.endSequence <= exec.sequence)))
  ) {
    throw new Error('Invalid saved execution; preserve the outbox and producer state')
  }
  return binding
}

export class StateStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.sessionsDir = path.join(dataDir, 'sessions')
    this.handoffsDir = path.join(dataDir, 'handoffs')
    this.runtimeDir = path.join(dataDir, 'runtime')
  }

  sessionDir(sessionId) {
    return path.join(this.sessionsDir, safeFileName(sessionId))
  }

  bindingPath(sessionId) {
    return path.join(this.sessionDir(sessionId), 'binding.json')
  }

  childPath(parentSessionId, childSessionId) {
    return path.join(this.sessionDir(parentSessionId), 'children', `${safeFileName(childSessionId)}.json`)
  }

  handoffPath(owner) {
    return path.join(this.handoffsDir, `${safeFileName(owner)}.json`)
  }

  contextPath() {
    return path.join(this.runtimeDir, 'context.json')
  }

  subagentLinksPath() {
    return path.join(this.runtimeDir, 'subagents.json')
  }

  async loadBinding(sessionId) {
    const existing = await readJsonOrUndefined(this.bindingPath(sessionId))
    if (!existing) {
      return {
        session: sessionId,
        snapshot: false,
        next: 1,
        acknowledged: 0,
        lastTranscriptStep: -1,
      }
    }
    return restoreBinding(existing)
  }

  async hasBinding(sessionId) {
    const existing = await readJsonOrUndefined(this.bindingPath(sessionId)).catch(() => undefined)
    return existing !== undefined
  }

  async saveBinding(binding) {
    const validated = restoreBinding(binding)
    await writeJsonAtomic(this.bindingPath(validated.session), validated)
    return validated
  }

  async listBindings() {
    let entries
    try {
      entries = await readdir(this.sessionsDir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const bindings = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const candidate = path.join(this.sessionsDir, entry.name, 'binding.json')
      const data = await readJsonOrUndefined(candidate).catch(() => undefined)
      if (data && typeof data.session === 'string') bindings.push(data)
    }
    return bindings
  }

  async joinedBindingAt(directory) {
    for (const binding of await this.listBindings()) {
      if (!binding.joined || !binding.thread) continue
      if (Array.isArray(binding.mounts) && binding.mounts.some((m) => samePath(m.directory, directory))) {
        return binding
      }
    }
    return undefined
  }

  async loadChildBinding(parentSessionId, childSessionId) {
    const existing = await readJsonOrUndefined(this.childPath(parentSessionId, childSessionId))
    return existing ? restoreBinding(existing) : undefined
  }

  async saveChildBinding(binding) {
    const validated = restoreBinding(binding)
    await writeJsonAtomic(this.childPath(validated.parentSession, validated.childSession), validated)
    return validated
  }

  async saveHandoff(handoff) {
    await writeJsonAtomic(this.handoffPath(handoff.owner), handoff)
    return handoff
  }

  async removeHandoff(owner) {
    await rm(this.handoffPath(owner), { force: true })
  }

  async findHandoffForDirectory(directory, now = Date.now()) {
    let entries
    try {
      entries = await readdir(this.handoffsDir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw error
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const file = path.join(this.handoffsDir, entry.name)
      const data = await readJsonOrUndefined(file).catch(() => undefined)
      if (!data || typeof data.directory !== 'string' || typeof data.owner !== 'string') continue
      if (typeof data.createdAt === 'number' && now - data.createdAt > HANDOFF_EXPIRY_MS) {
        await rm(file, { force: true }).catch(() => {})
        continue
      }
      if (samePath(data.directory, directory)) return data
    }
    return undefined
  }

  async recordActiveContext(ctx) {
    if (!ctx?.conversationId) return
    const existing = (await readJsonOrUndefined(this.contextPath()).catch(() => undefined)) ?? {
      byCwd: {},
      byConversation: {},
    }
    const entry = {
      conversationId: ctx.conversationId,
      cwd: ctx.cwd || '',
      workspacePaths: Array.isArray(ctx.workspacePaths) ? ctx.workspacePaths : [],
      transcriptPath: ctx.transcriptPath || '',
      artifactDirectoryPath: ctx.artifactDirectoryPath || '',
      modelName: ctx.modelName || '',
      updatedAt: Date.now(),
    }
    existing.latest = entry
    existing.byConversation = existing.byConversation ?? {}
    existing.byConversation[ctx.conversationId] = entry
    if (entry.cwd) {
      existing.byCwd = existing.byCwd ?? {}
      existing.byCwd[entry.cwd] = entry
    }
    // Keep the context table bounded to the 32 most recent conversations.
    const convEntries = Object.entries(existing.byConversation)
    if (convEntries.length > 32) {
      convEntries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
      existing.byConversation = Object.fromEntries(convEntries.slice(0, 32))
    }
    await writeJsonAtomic(this.contextPath(), existing)
  }

  async resolveActiveContext({ conversationId, cwd } = {}) {
    const existing = await readJsonOrUndefined(this.contextPath()).catch(() => undefined)
    if (!existing) return undefined

    // Explicit conversationId: strictly isolate to that conversation so sibling sessions never bleed in.
    if (conversationId) {
      const exact = existing.byConversation?.[conversationId]
      if (exact) return exact
      if (cwd) {
        return {
          conversationId,
          cwd,
          workspacePaths: [cwd],
          transcriptPath: '',
          artifactDirectoryPath: '',
          modelName: '',
        }
      }
      return undefined
    }

    // Explicit cwd without conversationId: match only a conversation in that exact workspace.
    if (cwd) {
      if (existing.byCwd) {
        for (const [key, entry] of Object.entries(existing.byCwd)) {
          if (samePath(key, cwd)) return entry
        }
      }
      if (existing.byConversation) {
        const matches = Object.values(existing.byConversation)
          .filter((entry) => entry?.cwd && samePath(entry.cwd, cwd))
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        if (matches.length) return matches[0]
      }
      return undefined
    }

    return existing.latest
  }

  async registerSubagentLink(childConversationId, link) {
    const map = (await readJsonOrUndefined(this.subagentLinksPath()).catch(() => undefined)) ?? {}
    map[childConversationId] = { ...link, updatedAt: Date.now() }
    const entries = Object.entries(map)
    if (entries.length > 128) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
      await writeJsonAtomic(this.subagentLinksPath(), Object.fromEntries(entries.slice(0, 128)))
      return
    }
    await writeJsonAtomic(this.subagentLinksPath(), map)
  }

  async getSubagentLink(childConversationId) {
    const map = await readJsonOrUndefined(this.subagentLinksPath()).catch(() => undefined)
    return map?.[childConversationId]
  }
}
