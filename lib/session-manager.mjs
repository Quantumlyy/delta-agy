/**
 * Core Delta session orchestration engine for Google Antigravity.
 *
 * Coordinates:
 * - Repository `.delta/settings.json` auto-sync activation
 * - Explicit `/delta-share`, `/delta-unshare`, `/delta-pause`, `/delta-join`, `/delta-setup`
 * - Durable outbox staging, partial-batch acknowledgment, retries, and offline conflict resolution
 * - Agent Blame (`delta thread capture start/stop`) + unified `git_patch` tool diffs
 * - Real-time `delta thread watch` streaming, `[Delta]` context injection, and turn supersession
 * - Subagent child threads (`--parent`, `--shared-worktrees` / `--isolated-worktrees`)
 */
import crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { DeltaCliClient, MissingCliError } from './delta-cli.mjs'
import { EditCaptureTracker } from './edit-capture.mjs'
import { errorText, isJsonObject } from './json.mjs'
import { acknowledgedPrefix, OUTBOX_CLEANUP_BATCH, OutboxStore, pendingCount } from './outbox.mjs'
import {
  canonicalPath,
  gitCheckoutRoot,
  gitRemotes,
  isWithin,
  pluginDataDir,
  pluginRoot,
  samePath,
} from './paths.mjs'
import { loadCheckoutPolicy, recordsAutomatically, saveCheckoutPolicy } from './project-policy.mjs'
import {
  AccessRequiredError,
  appendFailure,
  CheckoutUnavailableError,
  CHILD_CONTRACT_VERSION,
  classifyCommandFailure,
  DeltaCommandError,
  DeltaSendError,
  deliveryFailure,
  deliveryRetryDelay,
  invitationSummary,
  isPersonalOrganization,
  membersUrl,
  permanentFailureAdvice,
  reconnectDelay,
  remoteRefusal,
  TURN_ANNOTATION_CONTRACT_VERSION,
  validateJoinedMounts,
  validateThreadCheckout,
  validateThreadFrontier,
  worktreeHistory,
} from './protocol.mjs'
import { RemoteView, SavedLedger } from './remote-view.mjs'
import { StateStore } from './state.mjs'
import {
  buildToolFinishUpdate,
  buildToolStartUpdate,
  cleanToolOutput,
  exportTranscriptUpdates,
  extractSubagentConversationId,
  extractUserPromptText,
  mapStopReason,
  normalizeToolArgs,
  plannerMessageUpdates,
  planUpdateFromArgs,
  readTranscriptSteps,
  withLiveActivity,
} from './transcript.mjs'

const TURN_COMPLETE_DELIVERY_BUDGET_MS = 5_000
const PAUSE_DRAIN_MS = 5_000

async function readPluginVersion() {
  try {
    const manifest = JSON.parse(await readFile(path.join(pluginRoot(), 'plugin.json'), 'utf8'))
    if (typeof manifest?.version === 'string' && /^\d+\.\d+\.\d+$/.test(manifest.version)) {
      return manifest.version
    }
  } catch {
    // Optional metadata only.
  }
  return undefined
}

async function fetchConversationMetadata(conversationId) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN
  if (!addr || !csrf || !conversationId) return undefined
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1500)
    const response = await fetch(`http://${addr}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ conversationId }),
      signal: controller.signal,
    })
    clearTimeout(timer)
    if (!response.ok) return undefined
    const data = await response.json()
    return isJsonObject(data) ? data : undefined
  } catch {
    return undefined
  }
}

export class SessionManager {
  constructor(options = {}) {
    this.dataDir = options.dataDir ?? pluginDataDir()
    this.cli = options.cli ?? new DeltaCliClient()
    this.store = new StateStore(this.dataDir)
    this.outbox = new OutboxStore(path.join(this.dataDir, 'outbox'))
    this.captures = new EditCaptureTracker(this.cli, {
      onError: ({ session, action, error, firstDisable }) => {
        this._logDebug(`thread capture ${action} failed for ${session}: ${errorText(error)}`)
        if (firstDisable) {
          this._runtime(session).notices.push(
            `[Delta] Agent Blame capture disabled for this session: ${errorText(error)}. Conversation and file syncing continue normally.`,
          )
        }
      },
    })
    this.ownerPid = options.ownerPid ?? process.pid
    this.sessions = new Map()
    this.mounts = new Map()
    this.watches = new Map()
    this.handoffMounts = new Map()
    this.serialQueues = new Map()
    this.debugLog = []
    this._shuttingDown = false
    this._pluginVersionPromise = readPluginVersion()
  }

  _logDebug(message) {
    this.debugLog.push(`${new Date().toISOString()} ${message}`)
    if (this.debugLog.length > 200) this.debugLog.shift()
  }

  _runtime(sessionId) {
    let rt = this.sessions.get(sessionId)
    if (!rt) {
      rt = {
        sessionId,
        pauses: new Set(),
        retryAttempts: 0,
        retryTimer: undefined,
        deliveryNotice: undefined,
        retryReason: undefined,
        refusedOffline: false,
        cleanedThrough: 0,
        draining: undefined,
        activating: undefined,
        presence: [],
        children: [],
        remoteTurn: undefined,
        watchPhase: 'stopped',
        watchError: undefined,
        view: undefined,
        ledger: undefined,
        pendingToolCalls: new Map(),
        activeTurnId: undefined,
        supersededTurn: undefined,
        notices: [],
      }
      this.sessions.set(sessionId, rt)
    }
    return rt
  }

  _serial(key, fn) {
    const prev = this.serialQueues.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const cleanup = next.then(
      () => {
        if (this.serialQueues.get(key) === cleanup) this.serialQueues.delete(key)
      },
      () => {
        if (this.serialQueues.get(key) === cleanup) this.serialQueues.delete(key)
      },
    )
    this.serialQueues.set(key, cleanup)
    return next
  }

  _recordsOffline(binding) {
    return Boolean(binding && !binding.joined && this.cli._contractCache !== undefined)
  }

  _producerOf(binding) {
    return binding.producer ?? binding.session
  }

  _referenceOf(binding) {
    return binding.locator ?? binding.thread
  }

  _isPaused(rt) {
    return rt.pauses.size > 0
  }

  async _runningUpdate() {
    const version = await this._pluginVersionPromise
    return {
      sessionUpdate: 'state_update',
      state: 'running',
      ...(version
        ? { _meta: { delta: { producer_version: version, execution_location: 'local' } } }
        : { _meta: { delta: { execution_location: 'local' } } }),
    }
  }

  async _requireAuth() {
    const status = await this.cli.authStatus()
    if (status.status === 'signed_in') return status
    if (status.status === 'access_denied' && status.reason === 'terms_not_accepted') {
      const url = typeof status.url === 'string' ? status.url : 'https://dashboard.zed.dev/delta-beta'
      throw new AccessRequiredError(
        `Delta requires accepting its terms before syncing. Open ${url} in your browser, then retry.`,
        { status: 'terms_not_accepted', url },
      )
    }
    if (status.status === 'signed_out' || status.status === 'signing_in') {
      throw new AccessRequiredError(
        'Delta is not signed in. Run `delta auth login` (or call delta_auth with startLogin=true) to sign in via your browser, then retry.',
        { status: status.status },
      )
    }
    throw new AccessRequiredError(
      `Delta authentication status is "${status.status}": ${status.message ?? 'resolve sign-in in Delta and retry.'}`,
      { status: status.status },
    )
  }

  async _resolveContext(params = {}) {
    const stored = await this.store.resolveActiveContext({
      conversationId: params.conversationId,
      cwd: params.cwd,
    })
    return {
      conversationId: params.conversationId || stored?.conversationId || `session-${crypto.randomUUID()}`,
      cwd: params.cwd || stored?.cwd || process.cwd(),
      workspacePaths: params.workspacePaths ?? stored?.workspacePaths ?? [],
      transcriptPath: params.transcriptPath || stored?.transcriptPath || '',
      modelName: params.modelName || stored?.modelName || '',
    }
  }

  async _ensureWorktreeReference(directory, binding) {
    if (binding.checkoutReference && binding.checkout && samePath(binding.checkout, directory)) {
      return binding.checkoutReference
    }
    const existing = await this.cli.localWorktreesAt(directory)
    if (existing.length > 1) {
      throw new Error(
        `${directory} has several local worktree identities in Delta; select the intended one in the Delta app before retrying`,
      )
    }
    if (existing.length === 1) return existing[0]
    const created = await this.cli.worktreeCreate(directory)
    return created.reference
  }

  async _ensureWorktreeMount(sessionId, reference, directory) {
    const key = `worktree:${sessionId}:${directory}`
    const existing = this.mounts.get(key)
    if (existing && worktreeHistory(existing.reference) === worktreeHistory(reference)) {
      return existing.ready
    }
    if (existing) {
      await existing.stop().catch(() => {})
      this.mounts.delete(key)
    }
    const handle = await this.cli.spawnWorktreeMount({
      reference,
      directory,
      onExit: (info) => {
        if (this.mounts.get(key) === handle) this.mounts.delete(key)
        if (!info.stopped) this._logDebug(`worktree mount exited for ${sessionId}: ${info.code ?? info.signal}`)
      },
    })
    handle.reference = handle.ready.reference
    this.mounts.set(key, handle)
    return handle.ready
  }

  async _ensureThreadMount(sessionId, { thread, locator, owner, join = false }) {
    const key = `thread:${thread}:${owner}`
    const prior = this.mounts.get(key)
    const handle = await this.cli.spawnThreadMount({
      locator,
      owner,
      join,
      onExit: (info) => {
        if (this.mounts.get(key) === handle) this.mounts.delete(key)
        if (!info.stopped && !this._shuttingDown) {
          this._logDebug(`thread mount exited for ${sessionId}: ${info.code ?? info.signal}`)
          void this._remountJoined(sessionId, { thread, locator, owner })
        }
      },
    })
    this.mounts.set(key, handle)
    if (prior && prior !== handle) {
      await prior.stop().catch(() => {})
    }
    return handle.ready
  }

  async _remountJoined(sessionId, { thread, locator, owner }) {
    const binding = await this.store.loadBinding(sessionId)
    if (!binding.joined || binding.stopped || binding.thread !== thread) return
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise((r) => setTimeout(r, reconnectDelay(attempt)))
      if (this._shuttingDown) return
      try {
        const mounted = await this._ensureThreadMount(sessionId, { thread, locator, owner, join: false })
        await this._serial(sessionId, async () => {
          const cur = await this.store.loadBinding(sessionId)
          await this.store.saveBinding({ ...cur, mounts: mounted.worktrees, directory: mounted.directory })
        })
        this._runtime(sessionId).pauses.delete('verification')
        void this.drain(sessionId).catch(() => {})
        return
      } catch (error) {
        if (error instanceof DeltaCommandError && classifyCommandFailure(error) === 'permanent') return
      }
    }
  }

  async _stopSessionMounts(sessionId) {
    const prefixW = `worktree:${sessionId}:`
    const binding = await this.store.loadBinding(sessionId).catch(() => undefined)
    const ownerSuffix = binding?.owner ? `:${binding.owner}` : `:${sessionId}`
    const stopping = []
    for (const [key, handle] of [...this.mounts.entries()]) {
      if (key.startsWith(prefixW) || (key.startsWith('thread:') && key.endsWith(ownerSuffix))) {
        this.mounts.delete(key)
        stopping.push(handle.stop().catch(() => {}))
      }
    }
    await Promise.all(stopping)
  }

  async _ensureWatch(sessionId) {
    const rt = this._runtime(sessionId)
    if (this.watches.has(sessionId)) return
    const binding = await this.store.loadBinding(sessionId)
    const ref = this._referenceOf(binding)
    if (!ref || !binding.snapshot || binding.stopped) return

    const ledger = await SavedLedger.open(this.store.sessionDir(sessionId), binding.thread)
    rt.ledger = ledger
    rt.view = new RemoteView(binding.thread, ledger)

    const token = { stopped: false, handle: undefined, retryTimer: undefined, attempts: 0 }
    this.watches.set(sessionId, token)

    const connect = async () => {
      if (token.stopped || this._shuttingDown) return
      rt.watchPhase = 'connecting'
      const curBinding = await this.store.loadBinding(sessionId)
      const curRef = this._referenceOf(curBinding)
      if (!curRef || curBinding.stopped) {
        await this._stopWatch(sessionId)
        return
      }
      const startedAt = Date.now()
      let gotReady = false
      let fatalError

      try {
        const handle = await this.cli.spawnThreadWatch({
          reference: curRef,
          externalId: this._producerOf(curBinding),
          participate: true,
          ownerPid: this.ownerPid,
          onEvent: (event) => {
            if (token.stopped) return
            void this._handleWatchEvent(sessionId, event, () => {
              gotReady = true
              rt.watchPhase = 'live'
              rt.watchError = undefined
              rt.pauses.delete('watcher')
            })
          },
          onError: (error) => {
            if (token.stopped) return
            fatalError = error
            this._logDebug(`watch error for ${sessionId}: ${errorText(error)}`)
          },
          onExit: () => {
            if (token.stopped || this._shuttingDown) return
            if (token.handle === handle) token.handle = undefined
            if (fatalError instanceof DeltaCommandError && fatalError.hints?.retryable === false) {
              rt.watchPhase = 'failed'
              rt.watchError = fatalError.message
              rt.pauses.add('delivery')
              return
            }
            if (Date.now() - startedAt > 30_000) token.attempts = 0
            const delay = reconnectDelay(token.attempts++)
            rt.watchPhase = 'retrying'
            rt.watchError = fatalError ? errorText(fatalError) : 'Disconnected; reconnecting'
            if (!gotReady && !this._recordsOffline(curBinding)) {
              rt.pauses.add('watcher')
            }
            token.retryTimer = setTimeout(() => {
              token.retryTimer = undefined
              void connect()
            }, delay)
            token.retryTimer.unref?.()
          },
        })
        if (token.stopped) {
          await handle.stop().catch(() => {})
          return
        }
        token.handle = handle
      } catch (error) {
        if (token.stopped) return
        rt.watchPhase = 'retrying'
        rt.watchError = errorText(error)
        const delay = reconnectDelay(token.attempts++)
        token.retryTimer = setTimeout(() => {
          token.retryTimer = undefined
          void connect()
        }, delay)
        token.retryTimer.unref?.()
      }
    }

    await connect()
  }

  async _stopWatch(sessionId) {
    const token = this.watches.get(sessionId)
    if (!token) return
    token.stopped = true
    this.watches.delete(sessionId)
    if (token.retryTimer) clearTimeout(token.retryTimer)
    if (token.handle) await token.handle.stop().catch(() => {})
    const rt = this._runtime(sessionId)
    rt.watchPhase = 'stopped'
    await rt.ledger?.save().catch(() => {})
  }

  async _handleWatchEvent(sessionId, event, onLive) {
    const rt = this._runtime(sessionId)
    try {
      switch (event.type) {
        case 'ready': {
          rt.view?.reset()
          rt.children = []
          if (event.producer?.turn) {
            await this._observeProducerTurn(sessionId, event.producer.turn)
          }
          break
        }
        case 'item':
          rt.view?.upsert(event.item)
          break
        case 'item.append':
          rt.view?.appendText(event.id, event.text)
          break
        case 'remove':
          rt.view?.remove(event.id)
          break
        case 'comment':
          rt.view?.upsertComment(event.comment)
          break
        case 'comment.remove':
          rt.view?.removeComment(event.id)
          break
        case 'live':
          rt.view?.endSnapshot()
          onLive()
          void this.drain(sessionId).catch(() => {})
          break
        case 'producer.turn':
          await this._observeProducerTurn(sessionId, event)
          break
        case 'turn':
          rt.remoteTurn = event.state === 'running' ? event : undefined
          break
        case 'presence':
          rt.presence = event.users
          break
        case 'children':
          rt.children = event.children
          break
        case 'child': {
          const idx = rt.children.findIndex((c) => c.thread_id === event.child.thread_id)
          if (idx < 0) rt.children.push(event.child)
          else rt.children[idx] = event.child
          break
        }
        case 'child.remove':
          rt.children = rt.children.filter((c) => c.thread_id !== event.thread_id)
          break
        case 'worktrees': {
          const binding = await this.store.loadBinding(sessionId)
          if (binding.joined && binding.thread && binding.owner) {
            const changed =
              !Array.isArray(binding.mounts) ||
              event.worktrees.length !== binding.mounts.length ||
              event.worktrees.some((t) => !binding.mounts.some((m) => worktreeHistory(m.reference) === worktreeHistory(t.reference)))
            if (changed) {
              const mounted = await this._ensureThreadMount(sessionId, {
                thread: binding.thread,
                locator: binding.locator ?? binding.thread,
                owner: binding.owner,
                join: false,
              })
              await this._serial(sessionId, async () => {
                const cur = await this.store.loadBinding(sessionId)
                await this.store.saveBinding({ ...cur, directory: mounted.directory, mounts: mounted.worktrees })
              })
              rt.notices.push(
                `[Delta] Thread worktrees updated. Active mounted checkouts:\n${mounted.worktrees
                  .map((w) => `- ${w.name}: ${w.directory}`)
                  .join('\n')}`,
              )
            }
          }
          break
        }
      }
    } catch (error) {
      this._logDebug(`watch event handling error (${event.type}): ${errorText(error)}`)
    }
  }

  async _observeProducerTurn(sessionId, turn) {
    if (turn.status !== 'superseded') return
    await this._markTurnSuperseded(sessionId, turn.sequence)
  }

  async _markTurnSuperseded(sessionId, sequence) {
    const rt = this._runtime(sessionId)
    await this._serial(sessionId, async () => {
      const binding = await this.store.loadBinding(sessionId)
      if (!binding.execution || binding.execution.sequence !== sequence || binding.execution.endSequence) return
      binding.execution = { ...binding.execution, lost: true }
      await this.store.saveBinding(binding)
      rt.supersededTurn = sequence
    })
  }

  async _stageAndSave(sessionId, bodies) {
    const list = Array.isArray(bodies) ? bodies : [bodies]
    if (!list.length) return this.store.loadBinding(sessionId)
    return this._serial(sessionId, async () => {
      let binding = await this.store.loadBinding(sessionId)
      for (const body of list) {
        binding = await this.outbox.stage(this._producerOf(binding), binding, body)
      }
      return this.store.saveBinding(binding)
    })
  }

  async _verifyCheckout(binding) {
    const status = await this.cli.threadStatus(this._referenceOf(binding), this._producerOf(binding))
    validateThreadFrontier(status, binding)
    if (binding.joined) {
      validateJoinedMounts(status, binding.mounts ?? [])
    } else if (binding.checkout && binding.checkoutReference) {
      validateThreadCheckout(status, binding)
    }
    await this._serial(binding.session, async () => {
      const cur = await this.store.loadBinding(binding.session)
      const next = {
        ...cur,
        ...(status.url ? { url: status.url } : {}),
        ...(status.visibility ? { visibility: status.visibility } : {}),
        ...(status.upload ? { upload: status.upload } : {}),
      }
      await this.store.saveBinding(next)
    })
    return status
  }

  async drain(sessionId) {
    const rt = this._runtime(sessionId)
    if (this._isPaused(rt) || this._shuttingDown) return
    if (rt.draining) {
      await rt.draining
      const binding = await this.store.loadBinding(sessionId)
      if (!this._isPaused(rt) && binding.thread && pendingCount(binding) > 0) {
        return this.drain(sessionId)
      }
      return
    }
    const task = this._drainLoop(sessionId).catch((error) => {
      this._handleDrainError(sessionId, error)
      throw error
    })
    rt.draining = task
    try {
      await task
    } finally {
      if (rt.draining === task) rt.draining = undefined
    }
  }

  async _drainLoop(sessionId) {
    const rt = this._runtime(sessionId)
    while (!this._isPaused(rt) && !this._shuttingDown) {
      const binding = await this.store.loadBinding(sessionId)
      if (!binding.thread || binding.stopped || pendingCount(binding) === 0) return

      await this.cli.requireContract()

      if (!this._recordsOffline(binding)) {
        try {
          await this._verifyCheckout(binding)
          rt.pauses.delete('verification')
          rt.pauses.delete('checkout')
        } catch (error) {
          const permanent = classifyCommandFailure(error) === 'permanent'
          if (error instanceof CheckoutUnavailableError) {
            rt.pauses.add('checkout')
            throw new DeltaSendError(error.message, false)
          }
          if (permanent) rt.pauses.add('verification')
          throw error
        }
      }

      const folder = this._producerOf(binding)
      const { records, input } = await this.outbox.collectBatch(folder, binding)
      if (!records.length) return

      const result = await this.cli.threadAppend(
        {
          reference: this._referenceOf(binding),
          externalId: folder,
          local: this._recordsOffline(binding),
        },
        input,
      )

      const { count, fenced } = acknowledgedPrefix(result.stdout, binding.thread, records)
      if (count > 0) {
        const updated = await this._serial(sessionId, async () => {
          const cur = await this.store.loadBinding(sessionId)
          cur.acknowledged += count
          return this.store.saveBinding(cur)
        })
        if (updated.acknowledged - rt.cleanedThrough >= OUTBOX_CLEANUP_BATCH) {
          await this.outbox.cleanupAcknowledged(folder, updated.acknowledged).catch(() => {})
          rt.cleanedThrough = updated.acknowledged
        }
      }

      if (binding.execution && fenced.includes(binding.execution.sequence)) {
        await this._markTurnSuperseded(sessionId, binding.execution.sequence)
      }

      const failure =
        result.exitCode !== 0
          ? appendFailure(result.stdout, result.stderr, result.exitCode)
          : count !== records.length
            ? new DeltaCommandError('invalid_acknowledgment', 'append acknowledgment did not match sent records')
            : undefined

      if (failure) throw failure
    }

    rt.retryAttempts = 0
    rt.deliveryNotice = undefined
    rt.retryReason = undefined
    rt.refusedOffline = false
    if (rt.retryTimer) {
      clearTimeout(rt.retryTimer)
      rt.retryTimer = undefined
    }
  }

  _handleDrainError(sessionId, error) {
    const rt = this._runtime(sessionId)
    if (!(error instanceof DeltaCommandError)) return
    const decision = deliveryFailure(rt, error, rt.pauses.has('verification'))
    rt.deliveryNotice = decision.state.deliveryNotice
    if (error.code === 'reload_required') {
      rt.refusedOffline = true
    }
    if (!decision.retry) {
      rt.pauses.add(decision.pause)
      rt.retryReason = undefined
      rt.notices.push(
        `[Delta] Syncing paused: ${error.message}. ${permanentFailureAdvice(error.code, false, error.reason)}.`,
      )
      return
    }
    rt.retryReason = error.message
    if (!rt.retryTimer && !this._shuttingDown) {
      const delay = deliveryRetryDelay(rt.retryAttempts++, error.hints?.retryAfterMs)
      rt.retryTimer = setTimeout(() => {
        rt.retryTimer = undefined
        void this.drain(sessionId).catch(() => {})
      }, delay)
      rt.retryTimer.unref?.()
    }
  }

  async _drainWithin(sessionId, budgetMs) {
    let timer
    try {
      await Promise.race([
        this.drain(sessionId).catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, budgetMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async _activateAutomatic(sessionId, checkoutRoot, policy) {
    const rt = this._runtime(sessionId)
    if (rt.activating) return rt.activating
    const task = (async () => {
      try {
        const contractVer = await this.cli.requireContract()
        let binding = await this.store.loadBinding(sessionId)
        if (binding.stopped || binding.joined) return

        const created = await this.cli.threadCreate({
          externalId: this._producerOf(binding),
          organization: { id: policy.organization, visibility: policy.mode },
        })
        const reference = await this._ensureWorktreeReference(checkoutRoot, binding)
        const attached = await this.cli.worktreeAttach(reference, created.thread_id)
        await this._ensureWorktreeMount(sessionId, attached.reference, checkoutRoot)

        binding = await this._serial(sessionId, async () => {
          const cur = await this.store.loadBinding(sessionId)
          return this.store.saveBinding({
            ...cur,
            thread: created.thread_id,
            checkout: checkoutRoot,
            checkoutReference: attached.reference,
            organization: policy.organization,
            visibility: policy.mode,
            autoUpload: { mode: policy.mode, organization: policy.organization },
            snapshot: true,
            contractVersion: contractVer,
          })
        })
        this.captures.flushPendingForSession(sessionId, this._referenceOf(binding))
        await this._ensureWatch(sessionId)
        void this.drain(sessionId).catch(() => {})
      } catch (error) {
        this._logDebug(`automatic activation failed for ${sessionId}: ${errorText(error)}`)
      } finally {
        if (rt.activating === task) rt.activating = undefined
      }
    })()
    rt.activating = task
    return task
  }

  async _ensureChildThread(childSessionId, parentLink) {
    let binding = await this.store.loadBinding(childSessionId)
    if (binding.thread) return binding

    const parentBinding = await this.store.loadBinding(parentLink.parentSessionId)
    if (!parentBinding.thread || !parentBinding.snapshot || parentBinding.stopped) return undefined

    const contractVer = await this.cli.requireContract()
    if (contractVer < CHILD_CONTRACT_VERSION) return undefined

    const worktreesMode = parentLink.workspace === 'branch' || parentLink.workspace === 'share' ? 'isolated' : 'shared'
    const created = await this.cli.threadCreate({
      externalId: childSessionId,
      parent: {
        reference: this._referenceOf(parentBinding),
        name: parentLink.role || 'Subagent',
        worktrees: worktreesMode,
      },
    })

    const childRef = created.reference ?? created.thread_id
    binding = await this._serial(childSessionId, async () => {
      const cur = await this.store.loadBinding(childSessionId)
      return this.store.saveBinding({
        ...cur,
        thread: created.thread_id,
        locator: childRef,
        parentSession: parentLink.parentSessionId,
        parentExternalId: this._producerOf(parentBinding),
        checkout: parentBinding.checkout,
        checkoutReference: parentBinding.checkoutReference,
        autoUpload: parentBinding.autoUpload,
        snapshot: true,
        contractVersion: contractVer,
      })
    })
    this.captures.flushPendingForSession(childSessionId, childRef)
    return binding
  }

  async _claimHandoff(sessionId, handoff) {
    const contractVer = await this.cli.requireContract()
    await this.store.removeHandoff(handoff.owner)
    const mounted = await this._ensureThreadMount(sessionId, {
      thread: handoff.thread,
      locator: handoff.locator,
      owner: handoff.owner,
      join: false,
    })
    const existingHandoffMount = this.handoffMounts.get(handoff.owner)
    if (existingHandoffMount) {
      this.handoffMounts.delete(handoff.owner)
      if (existingHandoffMount.timer) clearTimeout(existingHandoffMount.timer)
      await existingHandoffMount.handle.stop().catch(() => {})
    }

    const binding = await this._serial(sessionId, async () => {
      const cur = await this.store.loadBinding(sessionId)
      return this.store.saveBinding({
        ...cur,
        thread: handoff.thread,
        locator: handoff.locator,
        joined: true,
        owner: handoff.owner,
        directory: mounted.directory,
        mounts: mounted.worktrees,
        snapshot: true,
        contractVersion: contractVer,
      })
    })

    await this._ensureWatch(sessionId)
    return binding
  }

  /**
   * Sync new Antigravity transcript steps (assistant thinking/text and any completed
   * tool outputs that weren't available immediately during PostToolUse).
   */
  async _syncTranscriptSteps(sessionId, transcriptPath, binding) {
    if (!transcriptPath || !binding.snapshot || binding.stopped) return
    const steps = await readTranscriptSteps(transcriptPath)
    if (!steps.length) return

    const rt = this._runtime(sessionId)
    const turnSeq = binding.execution?.sequence ?? binding.lastTurnSequence
    const toStage = []
    let maxSeen = binding.lastTranscriptStep ?? -1

    for (const step of steps) {
      const idx = step.step_index
      if (typeof idx !== 'number') continue

      // Fill in deferred tool outputs whose PostToolUse fired before transcript flushed.
      if (step.type === 'GENERIC' && rt.pendingToolCalls.has(idx)) {
        const pending = rt.pendingToolCalls.get(idx)
        rt.pendingToolCalls.delete(idx)
        const output = cleanToolOutput(step.content)
        const update = withLiveActivity(
          buildToolFinishUpdate({
            toolCallId: pending.toolCallId,
            error: pending.error,
            output,
            diffBlocks: pending.diffBlocks,
          }),
        )
        toStage.push(pending.turnSequence !== undefined ? { update, turnSequence: pending.turnSequence } : { update })
      }

      if (idx <= maxSeen) continue
      maxSeen = idx

      if (step.type === 'PLANNER_RESPONSE') {
        for (const update of plannerMessageUpdates(step)) {
          const live = withLiveActivity(update)
          toStage.push(turnSeq !== undefined ? { update: live, turnSequence: turnSeq } : { update: live })
        }
      }
    }

    if (toStage.length || maxSeen > (binding.lastTranscriptStep ?? -1)) {
      await this._serial(sessionId, async () => {
        let cur = await this.store.loadBinding(sessionId)
        for (const body of toStage) {
          cur = await this.outbox.stage(this._producerOf(cur), cur, body)
        }
        cur.lastTranscriptStep = Math.max(cur.lastTranscriptStep ?? -1, maxSeen)
        await this.store.saveBinding(cur)
      })
      void this.drain(sessionId).catch(() => {})
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle Hook Handlers (called via IPC from scripts/hook.mjs)
  // ---------------------------------------------------------------------------

  async handleHook(event) {
    const hookName = event?.hookEventName
    const sessionId = event?.conversationId
    if (!hookName || !sessionId) return {}

    await this.store.recordActiveContext(event).catch(() => {})

    switch (hookName) {
      case 'SessionStart':
        return this.onSessionStart(event)
      case 'PreInvocation':
        return this.onPreInvocation(event)
      case 'PreToolUse':
        return this.onPreToolUse(event)
      case 'PostToolUse':
        return this.onPostToolUse(event)
      case 'PostInvocation':
        return this.onPostInvocation(event)
      case 'Stop':
        return this.onStop(event)
      default:
        return {}
    }
  }

  async onSessionStart(event) {
    const sessionId = event.conversationId
    const cwd = event.cwd || event.workspacePaths?.[0]
    const injectSteps = []

    // 1. Check if this conversation is a subagent child of a recording parent.
    let parentLink = await this.store.getSubagentLink(sessionId)
    if (!parentLink) {
      const meta = await fetchConversationMetadata(sessionId)
      const parentId = meta?.metadata?.parentConversationId
      if (parentId) {
        parentLink = { parentSessionId: parentId, role: meta?.annotations?.title || 'Subagent' }
        await this.store.registerSubagentLink(sessionId, parentLink)
      }
    }
    if (parentLink) {
      await this._ensureChildThread(sessionId, parentLink).catch((err) => {
        this._logDebug(`child thread setup failed for ${sessionId}: ${errorText(err)}`)
      })
      return {}
    }

    // 2. Check for a pending `/delta-join` handoff targeting this folder.
    if (cwd) {
      const handoff = await this.store.findHandoffForDirectory(cwd)
      if (handoff) {
        try {
          const binding = await this._claimHandoff(sessionId, handoff)
          const worktreesList = (binding.mounts ?? []).map((w) => `- ${w.name}: ${w.directory}`).join('\n')
          injectSteps.push({
            systemMessage: {
              systemMessage:
                `[Delta] Joined shared thread ${binding.thread} (${binding.url ?? binding.locator}).\n` +
                `Mounted worktrees:\n${worktreesList}\n` +
                'Remote messages and review comments will appear automatically before each turn.',
            },
          })
          return { injectSteps }
        } catch (error) {
          injectSteps.push({
            systemMessage: {
              systemMessage: `[Delta] Failed to claim joined thread handoff: ${errorText(error)}. Retry /delta-join ${handoff.locator}.`,
            },
          })
          return { injectSteps }
        }
      }
    }

    // 3. Resume an existing binding or activate automatic `.delta/settings.json` syncing.
    const binding = await this.store.loadBinding(sessionId)
    if (binding.stopped) return {}

    if (binding.snapshot && binding.thread) {
      try {
        await this.cli.requireContract()
        if (binding.joined && binding.owner) {
          await this._ensureThreadMount(sessionId, {
            thread: binding.thread,
            locator: binding.locator ?? binding.thread,
            owner: binding.owner,
            join: false,
          })
        } else if (binding.checkout && binding.checkoutReference) {
          await this._ensureWorktreeMount(sessionId, binding.checkoutReference, binding.checkout)
        }
        await this._ensureWatch(sessionId)
        void this.drain(sessionId).catch(() => {})
      } catch (error) {
        this._logDebug(`session resume failed for ${sessionId}: ${errorText(error)}`)
      }
      return {}
    }

    if (cwd) {
      try {
        const root = await gitCheckoutRoot(cwd)
        const { policy } = await loadCheckoutPolicy(root)
        if (policy.problem) {
          injectSteps.push({
            systemMessage: {
              systemMessage: `[Delta] Could not read .delta/settings.json: ${policy.problem}. Automatic syncing is disabled until fixed.`,
            },
          })
          return { injectSteps }
        }
        if (recordsAutomatically(policy)) {
          await this._activateAutomatic(sessionId, root, policy)
        }
      } catch {
        // Not a Git checkout or policy absent; stay silent.
      }
    }

    return injectSteps.length ? { injectSteps } : {}
  }

  async onPreInvocation(event) {
    const sessionId = event.conversationId
    const rt = this._runtime(sessionId)

    // Stop immediately if a teammate superseded this running turn.
    if (rt.supersededTurn !== undefined) {
      const seq = rt.supersededTurn
      rt.supersededTurn = undefined
      await this._finishExecution(sessionId, seq, 'cancelled')
      return {
        injectSteps: [
          {
            errorMessage: {
              userMessage:
                'Shared Delta thread turn was superseded by another participant; stopped this Antigravity turn.',
            },
          },
        ],
        terminationBehavior: 'terminate',
      }
    }

    let binding = await this.store.loadBinding(sessionId)

    // Retry pending automatic activation on next prompt if offline/CLI failed at SessionStart.
    if (!binding.snapshot && !binding.stopped && event.cwd) {
      try {
        const root = await gitCheckoutRoot(event.cwd)
        const { policy } = await loadCheckoutPolicy(root)
        if (recordsAutomatically(policy)) {
          await this._activateAutomatic(sessionId, root, policy)
          binding = await this.store.loadBinding(sessionId)
        }
      } catch {
        // Not in a Git checkout.
      }
    }

    if (!binding.snapshot || binding.stopped) return {}

    // Ensure mount and watcher are running if this process just restarted.
    if (binding.thread && !this.watches.has(sessionId)) {
      if (binding.checkout && binding.checkoutReference && !binding.joined) {
        await this._ensureWorktreeMount(sessionId, binding.checkoutReference, binding.checkout).catch(() => {})
      }
      await this._ensureWatch(sessionId).catch(() => {})
    }

    // Start a new Delta turn if none is currently open.
    if (!binding.execution) {
      const running = await this._runningUpdate()
      const promptText = extractUserPromptText(event.lastUserInput)
      const isChildOpening = Boolean(binding.parentExternalId && binding.next === 1)

      binding = await this._serial(sessionId, async () => {
        let cur = await this.store.loadBinding(sessionId)
        const turnSeq = cur.next
        cur = await this.outbox.stage(this._producerOf(cur), cur, { turnSequence: turnSeq, update: running })
        cur.execution = { sequence: turnSeq, turnId: `turn-${turnSeq}` }
        cur.lastTurnSequence = turnSeq

        if (promptText) {
          const userUpdate = withLiveActivity({
            sessionUpdate: 'user_message',
            messageId: `turn:${turnSeq}:user`,
            content: [{ type: 'text', text: promptText }],
            ...(isChildOpening
              ? { _meta: { delta: { sender: { external_id: cur.parentExternalId } } } }
              : {}),
          })
          cur = await this.outbox.stage(this._producerOf(cur), cur, { turnSequence: turnSeq, update: userUpdate })
        }
        return this.store.saveBinding(cur)
      })
      void this.drain(sessionId).catch(() => {})
    } else if (event.transcriptPath) {
      await this._syncTranscriptSteps(sessionId, event.transcriptPath, binding)
    }

    // Inject any unseen remote teammate messages, comments, or Delta notices.
    const injectSteps = []
    if (rt.notices.length) {
      for (const notice of rt.notices.splice(0)) {
        injectSteps.push({ systemMessage: { systemMessage: notice } })
      }
    }
    if (rt.view) {
      const rows = rt.view.drainPendingRows()
      for (const row of rows) {
        injectSteps.push({ systemMessage: { systemMessage: row.text } })
        rt.view.commitRow(row)
      }
      if (rows.length) await rt.ledger?.save().catch(() => {})
    }

    return injectSteps.length ? { injectSteps } : {}
  }

  async onPreToolUse(event) {
    const sessionId = event.conversationId
    const rt = this._runtime(sessionId)

    if (rt.supersededTurn !== undefined) {
      return {
        decision: 'deny',
        reason: 'Shared Delta thread turn was superseded by another participant; stopping this turn.',
      }
    }

    const binding = await this.store.loadBinding(sessionId)
    if (!binding.snapshot || binding.stopped) return { decision: 'allow' }

    const toolCall = event.toolCall
    if (!toolCall?.id || !toolCall?.name) return { decision: 'allow' }
    const turnSeq = binding.execution?.sequence ?? binding.lastTurnSequence
    const contractVer = binding.contractVersion ?? this.cli._contractCache ?? 0

    // Agent Blame: start edit capture BEFORE the tool mutates files on disk.
    await this.captures.onPreToolUse({
      session: sessionId,
      reference: this._referenceOf(binding),
      externalId: this._producerOf(binding),
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: normalizeToolArgs(toolCall.args),
      contractVersion: contractVer,
    })

    // Map `update_steps` directly to ACP `plan_update` on contract >= 10.
    if (toolCall.name === 'update_steps' && contractVer >= TURN_ANNOTATION_CONTRACT_VERSION && turnSeq !== undefined) {
      const plan = planUpdateFromArgs(toolCall.args)
      if (plan) {
        await this._stageAndSave(sessionId, { update: plan, turnSequence: turnSeq })
        void this.drain(sessionId).catch(() => {})
      }
      return { decision: 'allow' }
    }

    const update = withLiveActivity(
      buildToolStartUpdate({
        toolCallId: toolCall.id,
        name: toolCall.name,
        args: toolCall.args,
        root: binding.checkout ?? binding.directory ?? event.cwd,
      }),
    )
    await this._stageAndSave(sessionId, turnSeq !== undefined ? { update, turnSequence: turnSeq } : { update })
    void this.drain(sessionId).catch(() => {})

    return { decision: 'allow' }
  }

  async onPostToolUse(event) {
    const sessionId = event.conversationId
    const binding = await this.store.loadBinding(sessionId)
    if (!binding.snapshot || binding.stopped) return {}

    const toolCall = event.toolCall
    if (!toolCall?.id || !toolCall?.name) return {}

    const contractVer = binding.contractVersion ?? this.cli._contractCache ?? 0
    const root = binding.checkout ?? binding.directory ?? event.cwd

    // Agent Blame: stop edit capture immediately after tool finishes and compute git_patch diff.
    const diffBlocks = await this.captures.onPostToolUse({
      toolCallId: toolCall.id,
      error: event.error,
      root,
    })

    if (toolCall.name === 'update_steps' && contractVer >= TURN_ANNOTATION_CONTRACT_VERSION) {
      return {}
    }

    // Attempt to read the tool output from transcript_full.jsonl at `stepIdx`.
    let output
    if (event.transcriptPath && typeof event.stepIdx === 'number') {
      const steps = await readTranscriptSteps(event.transcriptPath)
      const matched = steps.find((s) => s.step_index === event.stepIdx)
      if (matched) output = cleanToolOutput(matched.content)
    }

    // Track spawned Antigravity subagents so their child conversations attach as Delta child threads.
    if (toolCall.name === 'invoke_subagent' && typeof output === 'string') {
      const childConvId = extractSubagentConversationId(output)
      if (childConvId) {
        const args = normalizeToolArgs(toolCall.args)
        await this.store.registerSubagentLink(childConvId, {
          parentSessionId: sessionId,
          role: args.Role || args.TypeName || 'Subagent',
          workspace: args.Workspace || 'inherit',
        })
      }
    }

    const turnSeq = binding.execution?.sequence ?? binding.lastTurnSequence
    const rt = this._runtime(sessionId)

    if (output === undefined && !diffBlocks.length && !event.error && typeof event.stepIdx === 'number') {
      // Transcript not flushed yet; defer until PostInvocation / PreInvocation / Stop.
      rt.pendingToolCalls.set(event.stepIdx, {
        toolCallId: toolCall.id,
        error: event.error,
        diffBlocks,
        turnSequence: turnSeq,
      })
      return {}
    }

    const update = withLiveActivity(
      buildToolFinishUpdate({
        toolCallId: toolCall.id,
        error: event.error,
        output,
        diffBlocks,
      }),
    )
    await this._stageAndSave(sessionId, turnSeq !== undefined ? { update, turnSequence: turnSeq } : { update })
    void this.drain(sessionId).catch(() => {})
    return {}
  }

  async onPostInvocation(event) {
    const sessionId = event.conversationId
    const rt = this._runtime(sessionId)

    if (rt.supersededTurn !== undefined) {
      const seq = rt.supersededTurn
      rt.supersededTurn = undefined
      await this._finishExecution(sessionId, seq, 'cancelled')
      return {
        injectSteps: [
          {
            errorMessage: {
              userMessage:
                'Shared Delta thread turn was superseded by another participant; stopped this Antigravity turn.',
            },
          },
        ],
        terminationBehavior: 'terminate',
      }
    }

    const binding = await this.store.loadBinding(sessionId)
    if (binding.snapshot && !binding.stopped && event.transcriptPath) {
      await this._syncTranscriptSteps(sessionId, event.transcriptPath, binding)
    }
    return {}
  }

  async onStop(event) {
    const sessionId = event.conversationId
    const binding = await this.store.loadBinding(sessionId)
    if (!binding.snapshot || binding.stopped) return {}

    if (event.transcriptPath) {
      await this._syncTranscriptSteps(sessionId, event.transcriptPath, binding)
    }

    // Flush any pending tool calls that never appeared in transcript.
    const rt = this._runtime(sessionId)
    if (rt.pendingToolCalls.size) {
      const leftover = []
      for (const pending of rt.pendingToolCalls.values()) {
        const update = withLiveActivity(
          buildToolFinishUpdate({
            toolCallId: pending.toolCallId,
            error: pending.error,
            output: '',
            diffBlocks: pending.diffBlocks,
          }),
        )
        leftover.push(pending.turnSequence !== undefined ? { update, turnSequence: pending.turnSequence } : { update })
      }
      rt.pendingToolCalls.clear()
      await this._stageAndSave(sessionId, leftover)
    }

    // Update thread title from Antigravity ConversationService (if available) for owned threads.
    if (!binding.joined) {
      const meta = await fetchConversationMetadata(sessionId)
      const title = (meta?.annotations?.title || meta?.state?.summary || '').trim().slice(0, 200)
      if (title && title !== binding.title) {
        await this._serial(sessionId, async () => {
          let cur = await this.store.loadBinding(sessionId)
          if (cur.title === title) return
          cur = await this.outbox.stage(this._producerOf(cur), cur, {
            update: { sessionUpdate: 'session_info_update', title },
          })
          cur.title = title
          await this.store.saveBinding(cur)
        })
      }
    }

    const fresh = await this.store.loadBinding(sessionId)
    if (fresh.execution) {
      const stopReason = mapStopReason(event.terminationReason)
      await this._finishExecution(sessionId, fresh.execution.sequence, stopReason)
    }

    await this._drainWithin(sessionId, TURN_COMPLETE_DELIVERY_BUDGET_MS)
    return {}
  }

  async _finishExecution(sessionId, sequence, stopReason) {
    await this._serial(sessionId, async () => {
      let cur = await this.store.loadBinding(sessionId)
      if (!cur.execution || cur.execution.sequence !== sequence) return
      if (!cur.execution.endSequence) {
        cur = await this.outbox.stage(this._producerOf(cur), cur, {
          turnSequence: sequence,
          update: {
            sessionUpdate: 'state_update',
            state: 'idle',
            ...(stopReason ? { stopReason } : {}),
            ...(stopReason === 'error'
              ? { error: { code: -32603, message: 'Antigravity reported an execution error' } }
              : {}),
          },
        })
      }
      delete cur.execution
      await this.store.saveBinding(cur)
    })
  }

  // ---------------------------------------------------------------------------
  // MCP Tool Operations (also callable via IPC)
  // ---------------------------------------------------------------------------

  async auth(params = {}) {
    const cliPath = await this.cli.resolve()
    const status = await this.cli.authStatus()
    if (status.status === 'signed_in' || !params.startLogin) {
      return { cliPath, ...status }
    }
    const login = await this.cli.authLoginNoWait()
    return { cliPath, ...login }
  }

  async status(params = {}) {
    const ctx = await this._resolveContext(params)
    const binding = await this.store.loadBinding(ctx.conversationId)
    const rt = this._runtime(ctx.conversationId)

    let cliPath = null
    let cliError = null
    let contract = null
    let auth = null
    try {
      cliPath = await this.cli.resolve()
      contract = await this.cli.requireContract()
      auth = await this.cli.authStatus().catch((e) => ({ status: 'error', message: errorText(e) }))
    } catch (error) {
      cliError = errorText(error)
    }

    let policy = null
    let checkoutRoot = null
    try {
      checkoutRoot = await gitCheckoutRoot(ctx.cwd)
      policy = (await loadCheckoutPolicy(checkoutRoot)).policy
    } catch {
      // Not inside a Git checkout.
    }

    let liveStatus = null
    if (binding.thread && cliPath) {
      liveStatus = await this.cli
        .threadStatus(this._referenceOf(binding), this._producerOf(binding))
        .catch(() => null)
    }

    const captureStats = this.captures.statsFor(ctx.conversationId)
    const blameSupported = (contract ?? 0) >= 11

    return {
      conversationId: ctx.conversationId,
      cwd: ctx.cwd,
      checkoutRoot,
      cliPath,
      cliError,
      contractVersion: contract,
      agentBlameSupported: blameSupported,
      agentBlame: {
        supported: blameSupported,
        active: Boolean(blameSupported && binding.snapshot && !binding.stopped && binding.thread && !captureStats.disabledReason),
        attempted: captureStats.attempted,
        succeeded: captureStats.succeeded,
        failed: captureStats.failed,
        lastError: captureStats.lastError,
        lastErrorCode: captureStats.lastErrorCode,
        disabledReason: captureStats.disabledReason,
      },
      auth,
      policy,
      syncing: Boolean(binding.snapshot && !binding.stopped && binding.thread),
      paused: Boolean(binding.stopped),
      joined: Boolean(binding.joined),
      threadId: binding.thread ?? null,
      url: liveStatus?.url ?? binding.url ?? null,
      visibility: liveStatus?.visibility ?? binding.visibility ?? null,
      upload: liveStatus?.upload ?? binding.upload ?? null,
      checkout: binding.checkout ?? binding.directory ?? null,
      mounts: binding.mounts ?? null,
      pendingRecords: pendingCount(binding),
      acknowledgedRecords: binding.acknowledged,
      watchPhase: rt.watchPhase,
      watchError: rt.watchError ?? null,
      pauses: [...rt.pauses],
      refusedOffline: rt.refusedOffline,
      presence: rt.presence,
      children: rt.children,
    }
  }

  async setup(params = {}) {
    const ctx = await this._resolveContext(params)
    const root = await gitCheckoutRoot(ctx.cwd)
    const remotes = await gitRemotes(root)
    const refusal = remoteRefusal(remotes, '/delta-setup')
    if (refusal) throw new Error(`${refusal}.`)

    const contract = await this.cli.requireContract()
    await this._requireAuth()

    let organizations = await this.cli.orgList()
    let targetOrgId = params.organization

    if (params.createTeam) {
      const created = await this.cli.orgCreate(params.createTeam.trim())
      organizations = [...organizations, created]
      targetOrgId = created.id
      if (Array.isArray(params.inviteEmails) && params.inviteEmails.length) {
        await this.cli.orgInvite(created.id, params.inviteEmails)
      }
    }

    if (!params.mode) {
      const current = await loadCheckoutPolicy(root)
      return {
        status: 'needs_choice',
        checkoutRoot: root,
        contractVersion: contract,
        currentPolicy: current.policy,
        organizations,
        message: 'Choose a mode ("private", "organization", or "manual") and organization ID, then call delta_setup again.',
      }
    }

    if (!targetOrgId) {
      const chosen = organizations.find((o) => o.current) ?? organizations[0]
      targetOrgId = chosen?.id
    }
    if ((params.mode === 'private' || params.mode === 'organization') && !targetOrgId) {
      throw new Error(`Mode "${params.mode}" requires an organization ID; check /delta-org list.`)
    }
    if (params.mode === 'organization') {
      const orgObj = organizations.find((o) => o.id === targetOrgId)
      const auth = await this.cli.authStatus().catch(() => ({}))
      if (orgObj && isPersonalOrganization(orgObj, auth?.account?.login)) {
        throw new Error('Cannot use "organization" mode with a personal organization. Create a team or choose "private".')
      }
    }

    const saved = await saveCheckoutPolicy(root, params.mode, targetOrgId)
    let currentSessionShare = null
    if (params.syncCurrent && (params.mode === 'private' || params.mode === 'organization')) {
      currentSessionShare = await this.share({
        ...params,
        audience: params.mode,
      })
    }

    return {
      status: 'saved',
      policyPath: saved.path,
      excludedFromGit: saved.excluded,
      policy: saved.policy,
      currentSessionShare,
    }
  }

  async share(params = {}) {
    const ctx = await this._resolveContext(params)
    const sessionId = ctx.conversationId
    const rt = this._runtime(sessionId)

    let binding = await this.store.loadBinding(sessionId)
    if (binding.joined) {
      throw new Error(
        `This session joined an existing thread (${binding.thread}). Use /delta-join ${binding.locator ?? binding.thread} to reconnect instead of /delta-share.`,
      )
    }

    const root = await gitCheckoutRoot(ctx.cwd)
    const joinedAtRoot = await this.store.joinedBindingAt(root)
    if (joinedAtRoot) {
      throw new Error(
        `${root} is a mounted worktree for joined thread ${joinedAtRoot.url ?? joinedAtRoot.thread}; run /delta-join ${joinedAtRoot.locator ?? joinedAtRoot.thread} instead.`,
      )
    }

    const remotes = await gitRemotes(root)
    const refusal = remoteRefusal(remotes, '/delta-share')
    if (refusal) throw new Error(`${refusal}.`)

    const contractVer = await this.cli.requireContract()
    await this._requireAuth()

    // Determine audience: explicit emails -> invite, else 'organization' | 'private' | 'unchanged'
    const emails = Array.isArray(params.emails) ? params.emails.filter(Boolean) : []
    const audience = emails.length ? 'invite' : params.audience || 'organization'

    // Export earlier conversation history before creating/publishing on first share or resuming after pause.
    const wasStopped = Boolean(binding.stopped)
    if (!binding.snapshot) {
      const steps = await readTranscriptSteps(ctx.transcriptPath)
      const slice = wasStopped && binding.stopped?.lastTranscriptStep !== undefined
        ? steps.filter((s) => typeof s.step_index === 'number' && s.step_index > binding.stopped.lastTranscriptStep)
        : steps
      const updates = exportTranscriptUpdates(slice, {
        root,
        idPrefix: wasStopped ? `resumed:${binding.next}` : 'snapshot',
        plans: contractVer >= TURN_ANNOTATION_CONTRACT_VERSION,
      })
      const maxStep = steps.reduce((m, s) => (typeof s.step_index === 'number' ? Math.max(m, s.step_index) : m), -1)

      binding = await this._serial(sessionId, async () => {
        let cur = await this.store.loadBinding(sessionId)
        for (const update of updates) {
          cur = await this.outbox.stage(this._producerOf(cur), cur, { update })
        }
        cur.snapshot = true
        cur.lastTranscriptStep = Math.max(cur.lastTranscriptStep ?? -1, maxStep)
        delete cur.stopped
        return this.store.saveBinding(cur)
      })
    }

    rt.pauses.clear()
    rt.deliveryNotice = undefined
    rt.refusedOffline = false

    const policyFile = await loadCheckoutPolicy(root)
    let organization = binding.organization ?? policyFile.policy.organization
    if (!organization && audience === 'private') {
      const orgs = await this.cli.orgList()
      organization = (orgs.find((o) => o.current) ?? orgs[0])?.id
      if (!organization) {
        throw new Error('Delta has no organization to sync privately to; run /delta-org list.')
      }
    }

    if (!binding.thread || (audience === 'private' && !binding.autoUpload)) {
      const created = await this.cli.threadCreate({
        externalId: this._producerOf(binding),
        organization: organization ? { id: organization, visibility: 'private' } : undefined,
      })
      if (binding.thread && created.thread_id !== binding.thread) {
        throw new Error('Delta returned a different thread for this session; existing binding preserved')
      }
      binding = await this._serial(sessionId, async () => {
        const cur = await this.store.loadBinding(sessionId)
        return this.store.saveBinding({
          ...cur,
          thread: created.thread_id,
          contractVersion: contractVer,
          ...(organization ? { organization } : {}),
          ...(audience === 'private' ? { autoUpload: { mode: 'private', organization } } : {}),
        })
      })
    }

    const threadId = binding.thread
    const ref = await this._ensureWorktreeReference(root, binding)
    const attached = await this.cli.worktreeAttach(ref, threadId)
    await this._ensureWorktreeMount(sessionId, attached.reference, root)

    binding = await this._serial(sessionId, async () => {
      const cur = await this.store.loadBinding(sessionId)
      return this.store.saveBinding({
        ...cur,
        checkout: root,
        checkoutReference: attached.reference,
        contractVersion: contractVer,
      })
    })
    this.captures.flushPendingForSession(sessionId, threadId)

    let url = binding.url ?? null
    let inviteReport = null
    if (audience === 'organization') {
      const published = await this.cli.threadShare(threadId)
      url = published.url
      binding = await this._serial(sessionId, async () => {
        const cur = await this.store.loadBinding(sessionId)
        return this.store.saveBinding({ ...cur, url, visibility: 'organization' })
      })
    } else if (audience === 'invite') {
      const invited = await this.cli.threadInvite(threadId, emails)
      url = invited.url
      inviteReport = invitationSummary(invited.results, 'this session')
      binding = await this._serial(sessionId, async () => {
        const cur = await this.store.loadBinding(sessionId)
        return this.store.saveBinding({ ...cur, url, visibility: 'private' })
      })
    }

    await this._ensureWatch(sessionId)
    await this.drain(sessionId)
    const finalStatus = await this.cli.threadStatus(threadId, this._producerOf(binding)).catch(() => null)

    return {
      threadId,
      url: finalStatus?.url ?? url,
      visibility: finalStatus?.visibility ?? binding.visibility ?? (audience === 'organization' ? 'organization' : 'private'),
      checkout: root,
      agentBlameEnabled: contractVer >= 11,
      inviteSummary: inviteReport,
      acknowledgedRecords: (await this.store.loadBinding(sessionId)).acknowledged,
    }
  }

  async unshare(params = {}) {
    const ctx = await this._resolveContext(params)
    const binding = await this.store.loadBinding(ctx.conversationId)
    if (!binding.thread) {
      throw new Error('This session is not linked to a Delta thread yet.')
    }
    const receipt = await this.cli.threadUnshare(binding.thread)
    await this._serial(ctx.conversationId, async () => {
      const cur = await this.store.loadBinding(ctx.conversationId)
      await this.store.saveBinding({ ...cur, visibility: receipt.visibility })
    })
    return {
      threadId: receipt.thread_id,
      visibility: receipt.visibility,
      message: 'Thread is now private. Syncing continues, and explicitly invited people retain access.',
    }
  }

  async pause(params = {}) {
    const ctx = await this._resolveContext(params)
    const sessionId = ctx.conversationId
    const binding = await this.store.loadBinding(sessionId)

    if (binding.stopped) return { status: 'already_paused', queued: pendingCount(binding) }
    if (!binding.snapshot) return { status: 'not_syncing', queued: 0 }
    if (binding.joined) {
      throw new Error("A joined session cannot be paused because it works in the thread's mounted checkout.")
    }

    if (binding.thread) {
      await this._drainWithin(sessionId, PAUSE_DRAIN_MS)
    }

    const updated = await this._serial(sessionId, async () => {
      const cur = await this.store.loadBinding(sessionId)
      return this.store.saveBinding({
        ...cur,
        snapshot: false,
        stopped: { sequence: cur.next, lastTranscriptStep: cur.lastTranscriptStep ?? -1 },
      })
    })

    await this._stopWatch(sessionId)
    await this._stopSessionMounts(sessionId)
    this.captures.clearSession(sessionId)
    const rt = this._runtime(sessionId)
    rt.pauses.clear()

    return {
      status: 'paused',
      threadId: updated.thread ?? null,
      queued: pendingCount(updated),
      message: 'Delta syncing paused for this session. Run /delta-share to resume syncing in the same thread.',
    }
  }

  async join(params = {}) {
    const locator = String(params.locator ?? '').trim()
    if (!locator) throw new Error('A Delta thread link or thread ID is required (e.g., https://delta.dev/join/thread_...).')

    const ctx = await this._resolveContext(params)
    const sessionId = ctx.conversationId
    const contractVer = await this.cli.requireContract()
    await this._requireAuth()

    const existing = await this.store.loadBinding(sessionId)
    const status = await this.cli.threadStatus(locator, this._producerOf(existing))
    if (status.access.state !== 'granted') {
      throw new Error('Access to this Delta thread is not granted; check your sign-in, team membership, or invitation.')
    }
    if (status.worktrees.status === 'available' && status.worktrees.items.length === 0) {
      throw new Error('This Delta thread has no attached worktree to join.')
    }

    // Reconnect an already-joined session cleanly.
    if (existing.joined && existing.thread === status.thread_id) {
      const mounted = await this._ensureThreadMount(sessionId, {
        thread: existing.thread,
        locator: existing.locator ?? locator,
        owner: existing.owner ?? sessionId,
        join: false,
      })
      await this._serial(sessionId, async () => {
        const cur = await this.store.loadBinding(sessionId)
        await this.store.saveBinding({ ...cur, directory: mounted.directory, mounts: mounted.worktrees })
      })
      const rt = this._runtime(sessionId)
      rt.pauses.clear()
      await this._ensureWatch(sessionId)
      await this.drain(sessionId)
      return {
        status: 'reconnected',
        threadId: existing.thread,
        url: status.url ?? existing.url ?? locator,
        directory: mounted.directory,
        worktrees: mounted.worktrees,
      }
    }

    // If we are already inside the mounted directory or caller explicitly requests in-place join:
    const owner = params.inPlace ? sessionId : `agy-${crypto.randomUUID()}`
    const mounted = await this._ensureThreadMount(sessionId, {
      thread: status.thread_id,
      locator,
      owner,
      join: true,
    })

    const alreadyInMount = isWithin(ctx.cwd, mounted.directory)
    if (params.inPlace || alreadyInMount) {
      const binding = await this._serial(sessionId, async () => {
        const cur = await this.store.loadBinding(sessionId)
        return this.store.saveBinding({
          ...cur,
          thread: status.thread_id,
          locator,
          url: status.url ?? undefined,
          joined: true,
          owner,
          directory: mounted.directory,
          mounts: mounted.worktrees,
          snapshot: true,
          contractVersion: contractVer,
        })
      })
      await this._ensureWatch(sessionId)

      // Briefly allow the initial watch snapshot to arrive so we can return recent context immediately.
      const deadline = Date.now() + 3_000
      const rt = this._runtime(sessionId)
      while (!rt.view?.snapshotDone && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50))
      }
      const rows = rt.view ? rt.view.drainPendingRows() : []
      for (const row of rows) rt.view.commitRow(row)
      if (rows.length) await rt.ledger?.save().catch(() => {})

      return {
        status: 'joined_in_place',
        threadId: binding.thread,
        title: status.title,
        url: status.url ?? locator,
        directory: mounted.directory,
        worktrees: mounted.worktrees,
        recentHistory: rows.map((r) => r.text),
      }
    }

    // Standard handoff: mount stays alive in host while waiting for a fresh Antigravity session in `mounted.directory`.
    const handoff = {
      owner,
      thread: status.thread_id,
      locator,
      directory: mounted.directory,
      worktrees: mounted.worktrees,
      createdAt: Date.now(),
    }
    await this.store.saveHandoff(handoff)
    const key = `thread:${status.thread_id}:${owner}`
    const handle = this.mounts.get(key)
    if (handle) {
      const timer = setTimeout(async () => {
        const stillThere = await this.store.findHandoffForDirectory(mounted.directory, Date.now() - 1)
        if (stillThere?.owner === owner) {
          await this.store.removeHandoff(owner)
          this.mounts.delete(key)
          this.handoffMounts.delete(owner)
          await handle.stop().catch(() => {})
        }
      }, 10 * 60_000)
      timer.unref?.()
      this.handoffMounts.set(owner, { handle, timer })
    }

    return {
      status: 'mounted_for_handoff',
      threadId: status.thread_id,
      title: status.title,
      url: status.url ?? locator,
      directory: mounted.directory,
      worktrees: mounted.worktrees,
      nextSteps: [
        `Start a fresh Antigravity session in the mounted checkout: cd "${mounted.directory}" && agy`,
        `Or open "${mounted.directory}" in Antigravity App/IDE — the plugin will automatically connect to the thread and load its history.`,
        'To continue inside this current conversation instead without switching folders, call delta_join with inPlace: true.',
      ],
    }
  }

  async resolveConflict(params = {}) {
    const action = params.action
    if (action !== 'fork' && action !== 'discard') {
      throw new Error('Conflict action must be "fork" (Fork & Restore) or "discard" (Discard offline changes).')
    }
    const ctx = await this._resolveContext(params)
    const binding = await this.store.loadBinding(ctx.conversationId)
    if (!binding.thread) throw new Error('This session has no bound Delta thread.')

    const forked = action === 'fork' ? await this.cli.threadFork(binding.thread) : undefined
    await this.cli.threadDiscard(binding.thread)

    const rt = this._runtime(ctx.conversationId)
    rt.refusedOffline = false
    rt.pauses.delete('delivery')
    rt.retryAttempts = 0
    rt.deliveryNotice = undefined
    await this.drain(ctx.conversationId)

    return {
      status: 'resolved',
      action,
      threadId: binding.thread,
      ...(forked ? { forkedThreadId: forked.thread_id } : {}),
    }
  }

  async org(params = {}) {
    const action = params.action || 'list'
    switch (action) {
      case 'list':
        return { organizations: await this.cli.orgList() }
      case 'current':
        return { text: await this.cli.orgTextCommand('current') }
      case 'switch':
        if (!params.organizationId) throw new Error('organizationId is required for org switch')
        return { text: await this.cli.orgTextCommand({ switch: params.organizationId }) }
      case 'create':
        if (!params.name) throw new Error('name is required for org create')
        return { organization: await this.cli.orgCreate(params.name) }
      case 'invite': {
        if (!Array.isArray(params.emails) || !params.emails.length) {
          throw new Error('At least one email address is required for org invite')
        }
        if (params.organizationId) {
          const results = await this.cli.orgInvite(params.organizationId, params.emails)
          return { results, summary: invitationSummary(results, params.organizationId) }
        }
        return { text: await this.cli.orgTextCommand({ invite: params.emails }) }
      }
      case 'manage': {
        const orgs = await this.cli.orgList()
        const target =
          (params.organizationId ? orgs.find((o) => o.id === params.organizationId) : undefined) ??
          orgs.find((o) => o.current) ??
          orgs[0]
        if (!target) throw new Error('No Delta organization found.')
        return { organization: target, membersUrl: membersUrl(target.id) }
      }
      default:
        throw new Error(`Unsupported org action "${action}". Use list, current, switch, create, invite, or manage.`)
    }
  }

  async readThread(params = {}) {
    const ctx = await this._resolveContext(params)
    const binding = await this.store.loadBinding(ctx.conversationId)
    const thread = params.thread || binding.thread
    if (!thread) throw new Error('No thread ID provided and current session has no bound Delta thread.')
    const text = await this.cli.threadShow(thread, {
      format: params.format || 'messages',
      messages: params.messages || '1-20',
    })
    return { thread, text }
  }

  async update(params = {}) {
    if (params.checkOnly) {
      return this.cli.checkUpdate()
    }
    return this.cli.runUpdate()
  }

  async dispatch(method, params = {}) {
    switch (method) {
      case 'hook':
        return this.handleHook(params)
      case 'status':
        return this.status(params)
      case 'auth':
        return this.auth(params)
      case 'setup':
        return this.setup(params)
      case 'share':
        return this.share(params)
      case 'unshare':
        return this.unshare(params)
      case 'pause':
        return this.pause(params)
      case 'join':
        return this.join(params)
      case 'resolveConflict':
        return this.resolveConflict(params)
      case 'org':
        return this.org(params)
      case 'readThread':
        return this.readThread(params)
      case 'update':
        return this.update(params)
      default:
        throw new Error(`Unknown Delta IPC method: ${method}`)
    }
  }

  async shutdown() {
    if (this._shuttingDown) return
    this._shuttingDown = true

    for (const rt of this.sessions.values()) {
      if (rt.retryTimer) clearTimeout(rt.retryTimer)
    }
    for (const entry of this.handoffMounts.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }

    const watchStops = [...this.watches.keys()].map((id) => this._stopWatch(id).catch(() => {}))
    const mountStops = [...this.mounts.values()].map((h) => h.stop().catch(() => {}))
    this.mounts.clear()
    this.handoffMounts.clear()

    await Promise.all([...watchStops, ...mountStops])
  }
}
