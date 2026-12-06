/**
 * Agent Blame edit capture manager (`delta thread capture start` / `stop`).
 *
 * Antigravity modifies workspace files directly via tools (`edit_file`, `write_file`,
 * `run_command`). Delta observes those edits through its mounted checkout and attributes
 * them to the exact `toolCallId` bracketed by `thread capture start --started-at <ms>`
 * and `thread capture stop --ended-at <ms>` (recording contract >= 11).
 *
 * Also snapshots target files before `edit_file` / `write_file` so `PostToolUse` can
 * emit a unified `git_patch` diff in the `tool_call_update` record.
 */
import { readFile, stat } from 'node:fs/promises'
import { buildEditDiff } from './diff.mjs'
import { CAPTURE_CONTRACT_VERSION, classifyCommandFailure, DeltaCommandError } from './protocol.mjs'

const EDITING_TOOLS = new Set([
  'edit_file',
  'write_file',
  'run_command',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'apply_patch',
  'delete_file',
])

const FILE_SNAPSHOT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
])

const START_TIMEOUT_MS = 5_000
const STOP_TIMEOUT_MS = 60_000
const MAX_SNAPSHOT_BYTES = 512 * 1024

export function capturesEdits(toolName) {
  return EDITING_TOOLS.has(toolName)
}

export function extractTargetFilePath(toolName, args) {
  if (!FILE_SNAPSHOT_TOOLS.has(toolName) || !args || typeof args !== 'object') return undefined
  const candidate = args.Path ?? args.TargetFile ?? args.file_path
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined
}

async function readTextIfSmall(filePath) {
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size > MAX_SNAPSHOT_BYTES) return undefined
    const buf = await readFile(filePath)
    if (buf.includes(0)) return undefined
    return buf.toString('utf8')
  } catch {
    return undefined
  }
}

export class EditCapture {
  constructor(cli, session, call, startedAt, callbacks = {}) {
    this.cli = cli
    this.session = session
    this.call = call
    this.startedAt = startedAt
    this.callbacks = callbacks
    this.reference = undefined
    this.endedAt = undefined
  }

  submit(reference) {
    if (this.reference || !reference) return
    this.reference = reference
    this._send('start', this.startedAt)
    if (this.endedAt !== undefined) {
      this._send('stop', this.endedAt)
    }
  }

  stop(endedAt = Date.now()) {
    if (this.endedAt !== undefined) return
    this.endedAt = endedAt
    if (this.reference) {
      this._send('stop', endedAt)
    }
  }

  _send(action, atMs) {
    const timeoutMs = action === 'start' ? START_TIMEOUT_MS : STOP_TIMEOUT_MS
    this.callbacks.onAttempt?.({ session: this.session, action, toolCallId: this.call.toolCallId })
    void this.cli
      .threadCapture({ ...this.call, reference: this.reference }, action, atMs, timeoutMs)
      .then(
        () => this.callbacks.onSuccess?.({ session: this.session, action, toolCallId: this.call.toolCallId }),
        (error) => this.callbacks.onError?.({ session: this.session, action, toolCallId: this.call.toolCallId, error }),
      )
  }
}

export class EditCaptureTracker {
  constructor(cli, callbacks = {}) {
    this.cli = cli
    // Accept either a legacy `(action, error)` callback or a structured callbacks object.
    this.callbacks =
      typeof callbacks === 'function'
        ? { onError: ({ action, error }) => callbacks(action, error) }
        : callbacks
    this.captures = new Map()
    this.snapshots = new Map()
    this.pendingBySession = new Map()
    this.statsBySession = new Map()
  }

  statsFor(session) {
    let stats = this.statsBySession.get(session)
    if (!stats) {
      stats = {
        attempted: 0,
        succeeded: 0,
        failed: 0,
        lastError: null,
        lastErrorCode: null,
        disabledReason: null,
      }
      this.statsBySession.set(session, stats)
    }
    return stats
  }

  async onPreToolUse({ session, reference, externalId, toolCallId, toolName, args, contractVersion }) {
    if (!toolCallId || !capturesEdits(toolName)) return

    const filePath = extractTargetFilePath(toolName, args)
    if (filePath) {
      const before = await readTextIfSmall(filePath)
      this.snapshots.set(toolCallId, { filePath, before })
    }

    if ((contractVersion ?? 0) < CAPTURE_CONTRACT_VERSION) return
    const stats = this.statsFor(session)
    if (stats.disabledReason) return

    const capture = new EditCapture(this.cli, session, { externalId, toolCallId }, Date.now(), {
      onAttempt: () => {
        stats.attempted++
      },
      onSuccess: (info) => {
        stats.succeeded++
        stats.lastError = null
        stats.lastErrorCode = null
        this.callbacks.onSuccess?.(info)
      },
      onError: (info) => {
        stats.failed++
        stats.lastError = info.error instanceof Error ? info.error.message : String(info.error)
        stats.lastErrorCode = info.error instanceof DeltaCommandError ? info.error.code : null
        const permanent = info.error instanceof DeltaCommandError && classifyCommandFailure(info.error) === 'permanent'
        const firstDisable = permanent && !stats.disabledReason
        if (firstDisable) {
          stats.disabledReason = stats.lastError
        }
        this.callbacks.onError?.({ ...info, permanent, firstDisable })
      },
    })
    this.captures.set(toolCallId, capture)

    if (reference) {
      capture.submit(reference)
    } else {
      let pending = this.pendingBySession.get(session)
      if (!pending) {
        pending = new Set()
        this.pendingBySession.set(session, pending)
      }
      pending.add(capture)
    }
  }

  async onPostToolUse({ toolCallId, error, root }) {
    const capture = this.captures.get(toolCallId)
    if (capture) {
      capture.stop(Date.now())
      this.captures.delete(toolCallId)
    }

    const snap = this.snapshots.get(toolCallId)
    this.snapshots.delete(toolCallId)
    if (!snap || error) return []

    const after = await readTextIfSmall(snap.filePath)
    return buildEditDiff({
      filePath: snap.filePath,
      before: snap.before,
      after,
      root,
    })
  }

  flushPendingForSession(session, reference) {
    const pending = this.pendingBySession.get(session)
    if (!pending || !reference) return
    const stats = this.statsFor(session)
    if (stats.disabledReason) {
      this.pendingBySession.delete(session)
      return
    }
    for (const capture of pending) {
      capture.submit(reference)
    }
    this.pendingBySession.delete(session)
  }

  clearSession(session) {
    this.pendingBySession.delete(session)
    this.statsBySession.delete(session)
  }
}
