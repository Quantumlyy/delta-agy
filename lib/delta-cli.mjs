/**
 * Pure Node.js Delta CLI wrapper:
 * - Discovers Zed's Delta CLI cleanly (skipping git-delta via `thread contract`)
 * - Executes one-shot `delta --json` commands with typed validation
 * - Manages long-lived `worktree mount`, `thread mount`, and `thread watch` processes
 */
import { spawn } from 'node:child_process'
import { access, constants, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { errorText, isJsonObject } from './json.mjs'
import {
  checkResult,
  checkoutStillSyncing,
  commandErrorFromEnvelope,
  contractRefusal,
  ContractRefusalError,
  contractVersion,
  createdOrganizationFrom,
  DeltaCommandError,
  INTEGRATION_ENV,
  inviteResultsFrom,
  localWorktreesAt,
  managedCheckoutAt,
  organizationsFrom,
  parseInstallUpdate,
  parseThreadContract,
  parseThreadFork,
  parseThreadMount,
  parseThreadStatus,
  parseWatchEvent,
  PRODUCER_NAME,
  SOURCE,
  threadInvitationsFrom,
  validateAttachmentReceipt,
  validateCreationReceipt,
  validatePublicationReceipt,
  validateUnshareReceipt,
  validateWorktreeCreationReceipt,
  validateWorktreeDetachmentReceipt,
  validateWorktreeMembershipReceipt,
} from './protocol.mjs'

export const CONTRACT_TIMEOUT_MS = 30_000
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000
export const MOUNT_TIMEOUT_MS = 600_000
export const MAX_WATCH_LINE = 16 * 1024 * 1024

export class MissingCliError extends Error {
  constructor(message, passedOver = []) {
    super(message)
    this.name = 'MissingCliError'
    this.passedOver = passedOver
  }
}

async function isExecutableFile(filePath) {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return false
    if (process.platform !== 'win32') {
      await access(filePath, constants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

function defaultInstallCandidates() {
  const home = os.homedir()
  if (process.platform === 'darwin') {
    return [
      path.join(home, 'Applications', 'Delta.app', 'Contents', 'MacOS', 'delta'),
      '/Applications/Delta.app/Contents/MacOS/delta',
    ]
  }
  if (process.platform === 'linux') {
    return [path.join(home, '.local', 'delta.app', 'bin', 'delta')]
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
    const programFiles = process.env.ProgramFiles
    return [
      ...(localAppData ? [path.join(localAppData, 'Programs', 'Delta', 'bin', 'delta.exe')] : []),
      ...(programFiles ? [path.join(programFiles, 'Delta', 'bin', 'delta.exe')] : []),
    ]
  }
  return []
}

async function discoverCandidates() {
  const candidates = []
  const seen = new Set()
  const add = (candidatePath, trustedInstall) => {
    const resolved = path.resolve(candidatePath)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ path: resolved, trustedInstall })
  }

  if (process.env.DELTA_CLI_PATH && (await isExecutableFile(process.env.DELTA_CLI_PATH))) {
    add(process.env.DELTA_CLI_PATH, true)
    return candidates
  }

  const binName = process.platform === 'win32' ? 'delta.exe' : 'delta'
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue
    const candidate = path.join(dir, binName)
    if (await isExecutableFile(candidate)) add(candidate, false)
  }

  for (const installedPath of defaultInstallCandidates()) {
    if (await isExecutableFile(installedPath)) add(installedPath, true)
  }

  return candidates
}

async function runRawProcess(executable, args, options = {}) {
  const { stdin, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, env = {}, cwd } = options
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024

  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd,
      env: { ...process.env, ...INTEGRATION_ENV, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let isStdoutTruncated = false
    let isStderrTruncated = false
    let settled = false
    let timedOut = false

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true
            try {
              child.kill('SIGTERM')
            } catch {}
            setTimeout(() => {
              try {
                child.kill('SIGKILL')
              } catch {}
            }, 2000).unref()
          }, timeoutMs)
        : undefined

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length
      if (stdoutBytes <= maxBytes) stdout += chunk.toString('utf8')
      else isStdoutTruncated = true
    })

    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length
      if (stderrBytes <= maxBytes) stderr += chunk.toString('utf8')
      else isStderrTruncated = true
    })

    child.on('error', (error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      reject(error)
    })

    child.on('close', (exitCode, signal) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (timedOut) {
        reject(new DeltaCommandError('timeout', `Delta command timed out after ${timeoutMs}ms`, { retryable: true }))
        return
      }
      resolve({ stdout, stderr, exitCode, signal, isStdoutTruncated, isStderrTruncated })
    })

    if (stdin !== undefined) {
      child.stdin.end(stdin, 'utf8')
    } else {
      child.stdin.end()
    }
  })
}

async function answersAsDelta(executable) {
  try {
    const res = await runRawProcess(executable, ['--json', 'thread', 'contract'], {
      timeoutMs: CONTRACT_TIMEOUT_MS,
    })
    parseThreadContract(res.stdout)
    return true
  } catch {
    return false
  }
}

function missingCliMessage(passedOver) {
  const others =
    passedOver.length === 0
      ? ''
      : ` (${passedOver.join(', ')} ${passedOver.length === 1 ? 'is another program' : 'are other programs'} named delta, not Zed's Delta CLI.)`
  return `Delta CLI not found.${others} Install Delta from https://delta.dev or set DELTA_CLI_PATH.`
}

export class DeltaCliClient {
  constructor() {
    this._executable = undefined
    this._contractCache = undefined
  }

  resetCache() {
    this._executable = undefined
    this._contractCache = undefined
  }

  async resolve() {
    if (this._executable && (await isExecutableFile(this._executable))) {
      return this._executable
    }
    this._executable = undefined
    const candidates = await discoverCandidates()
    const passedOver = []
    for (const candidate of candidates) {
      if (candidate.trustedInstall) {
        this._executable = candidate.path
        return candidate.path
      }
      if (await answersAsDelta(candidate.path)) {
        this._executable = candidate.path
        return candidate.path
      }
      passedOver.push(candidate.path)
    }
    throw new MissingCliError(missingCliMessage(passedOver), passedOver)
  }

  async runJson(args, options = {}) {
    const executable = await this.resolve()
    return runRawProcess(executable, ['--json', ...args], options)
  }

  async command(args, name, options = {}) {
    let result
    try {
      result = await this.runJson(args, options)
    } catch (error) {
      if (error instanceof DeltaCommandError || error instanceof MissingCliError) throw error
      throw new DeltaCommandError(
        'process_failed',
        `${name}: cannot run Delta CLI (${errorText(error)})`,
        { retryable: true },
      )
    }
    return checkResult(result, name)
  }

  async threadContract() {
    let result
    try {
      result = await this.runJson(['thread', 'contract'], { timeoutMs: CONTRACT_TIMEOUT_MS })
    } catch (error) {
      if (error instanceof MissingCliError) throw error
      throw new Error(`thread contract: cannot run Delta CLI (${errorText(error)})`)
    }
    if (result.isStdoutTruncated || result.isStderrTruncated) {
      throw new Error('thread contract: Delta CLI output truncated; no contract assumed')
    }
    if (result.exitCode !== 0 && !result.stdout.trim()) return undefined
    return parseThreadContract(result.stdout)
  }

  async requireContract({ forceRefresh = false } = {}) {
    if (!forceRefresh && this._contractCache !== undefined) return this._contractCache
    const range = await this.threadContract()
    const refusal = contractRefusal(range)
    if (refusal) throw new ContractRefusalError(refusal)
    const negotiated = contractVersion(range)
    this._contractCache = negotiated
    return negotiated
  }

  async authStatus() {
    const executable = await this.resolve()
    const result = await runRawProcess(executable, ['--json', 'auth', 'status'], { timeoutMs: 60_000 })
    let parsed
    try {
      parsed = JSON.parse(result.stdout.trim())
    } catch {
      throw new Error(`auth status: expected JSON from Delta CLI (${result.stderr.trim() || `exit ${result.exitCode}`})`)
    }
    const failure = isJsonObject(parsed) ? commandErrorFromEnvelope(parsed.error, 'auth status') : undefined
    if (failure) throw failure
    if (!isJsonObject(parsed) || typeof parsed.status !== 'string') {
      throw new Error('Delta returned no authentication status; update Delta and retry')
    }
    return parsed
  }

  async authLoginNoWait() {
    const executable = await this.resolve()
    const result = await runRawProcess(executable, ['--json', 'auth', 'login', '--no-wait'], { timeoutMs: 60_000 })
    const parsed = JSON.parse(result.stdout.trim())
    const failure = isJsonObject(parsed) ? commandErrorFromEnvelope(parsed.error, 'auth login') : undefined
    if (failure) throw failure
    return parsed
  }

  async authWait(loginId, timeoutMs = 16 * 60_000) {
    const executable = await this.resolve()
    const result = await runRawProcess(executable, ['--json', 'auth', 'wait', loginId], { timeoutMs })
    const parsed = JSON.parse(result.stdout.trim())
    const failure = isJsonObject(parsed) ? commandErrorFromEnvelope(parsed.error, 'auth wait') : undefined
    if (failure) throw failure
    return parsed
  }

  async orgList(timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
    return organizationsFrom(await this.command(['org', 'list'], 'org list', { timeoutMs }))
  }

  async orgCreate(name) {
    return createdOrganizationFrom(await this.command(['org', 'create', '--', name], 'org create'))
  }

  async orgInvite(organizationId, emails) {
    return inviteResultsFrom(
      await this.command(['org', 'invite', '--org', organizationId, '--', ...emails], 'org invite'),
    )
  }

  async orgTextCommand(request) {
    const executable = await this.resolve()
    const args =
      typeof request === 'string'
        ? [request]
        : 'switch' in request
          ? ['switch', '--', request.switch]
          : ['invite', '--', ...request.invite]
    const result = await runRawProcess(executable, ['org', ...args], { timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS })
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || `delta org exited with code ${result.exitCode}`)
    }
    return result.stdout.trim()
  }

  async threadCreate({ externalId, organization, parent }) {
    const args = [
      'thread',
      'create',
      '--source',
      SOURCE,
      '--external-id',
      externalId,
      ...(organization ? ['--organization', organization.id, '--visibility', organization.visibility] : []),
      ...(parent ? ['--parent', parent.reference] : []),
      ...(parent?.name ? ['--name', parent.name] : []),
      ...(parent?.worktrees ? [`--${parent.worktrees}-worktrees`] : []),
      ...(parent?.fork ? ['--fork-external-id', parent.fork.externalId, '--fork-after', parent.fork.after] : []),
      ...(parent?.fork?.withoutWorktrees ? ['--no-worktrees'] : []),
    ]
    const created = await this.command(args, 'thread create')
    return validateCreationReceipt(created)
  }

  async threadStatus(locator, externalId) {
    const result = await this.runJson(
      ['thread', 'status', locator, '--source', SOURCE, '--external-id', externalId],
      { timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS, maxBytes: 16 * 1024 * 1024 },
    )
    if (result.isStdoutTruncated || result.isStderrTruncated) {
      throw new Error('thread status: Delta CLI output truncated')
    }
    const text = result.stdout.trim()
    if (!text) {
      throw new DeltaCommandError(
        'process_failed',
        `thread status: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
        { retryable: true },
      )
    }
    return parseThreadStatus(text)
  }

  async threadShare(thread) {
    const shared = await this.command(['thread', 'share', thread, '--visibility', 'organization'], 'thread share')
    return validatePublicationReceipt(shared, thread)
  }

  async threadUnshare(thread) {
    const unshared = await this.command(['thread', 'unshare', thread], 'thread unshare')
    return validateUnshareReceipt(unshared, thread)
  }

  async threadInvite(thread, emails) {
    const invited = await this.command(['thread', 'invite', thread, '--', ...emails], 'thread invite')
    return threadInvitationsFrom(invited, thread)
  }

  async threadAppend({ reference, externalId, local }, jsonlInput) {
    const args = [
      'thread',
      'append',
      reference,
      '--source',
      SOURCE,
      '--external-id',
      externalId,
      ...(local ? ['--acknowledge', 'local'] : []),
      '--producer-name',
      PRODUCER_NAME,
    ]
    await this.resolve()
    try {
      const result = await this.runJson(args, {
        stdin: jsonlInput,
        timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
      })
      if (result.isStdoutTruncated || result.isStderrTruncated) {
        throw new DeltaCommandError('command_failed', 'append output was truncated, so no acknowledgment is assumed')
      }
      return result
    } catch (error) {
      if (error instanceof DeltaCommandError || error instanceof MissingCliError) throw error
      throw new DeltaCommandError('process_failed', `append did not finish (${errorText(error)})`, {
        retryable: true,
      })
    }
  }

  async threadStop(thread) {
    return this.command(['thread', 'stop', thread], 'thread stop')
  }

  async threadFork(thread) {
    const result = await this.runJson(['thread', 'fork', thread], { timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS })
    if (result.isStdoutTruncated || result.isStderrTruncated) {
      throw new DeltaCommandError('command_failed', 'thread fork output was truncated')
    }
    return parseThreadFork(result.stdout)
  }

  async threadDiscard(thread) {
    return this.command(['thread', 'discard', thread, '--force'], 'thread discard')
  }

  async threadCapture({ reference, externalId, toolCallId }, action, atMs, timeoutMs = 15_000) {
    const flag = action === 'start' ? '--started-at' : '--ended-at'
    await this.command(
      [
        'thread',
        'capture',
        action,
        reference,
        '--source',
        SOURCE,
        '--external-id',
        externalId,
        '--tool-call-id',
        toolCallId,
        flag,
        String(Math.floor(atMs)),
      ],
      `thread capture ${action}`,
      { timeoutMs },
    )
  }

  async threadShow(thread, { format = 'messages', messages = '1-20' } = {}) {
    const executable = await this.resolve()
    const args = ['thread', 'show', thread, '--format', format]
    if (messages) args.push('--messages', messages)
    const result = await runRawProcess(executable, args, { timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS })
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || `delta thread show exited ${result.exitCode}`)
    }
    return result.stdout.trim()
  }

  async threadMerge(childReference, parentThreadId) {
    return this.command(['thread', 'merge', childReference, '--into', parentThreadId], 'thread merge')
  }

  async worktreeList(timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
    return this.command(['worktree', 'list'], 'worktree list', { timeoutMs })
  }

  async localWorktreesAt(directory) {
    return localWorktreesAt(await this.worktreeList(), directory)
  }

  async managedCheckout(directory, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
    return managedCheckoutAt(await this.worktreeList(timeoutMs), directory)
  }

  async checkoutSyncing(directory, timeoutMs = 10_000) {
    return checkoutStillSyncing(await this.worktreeList(timeoutMs), directory)
  }

  async worktreeCreate(directory) {
    const created = await this.command(['worktree', 'create', directory], 'worktree create')
    return validateWorktreeCreationReceipt(created)
  }

  async worktreeAttach(reference, thread) {
    const attached = await this.command(['worktree', 'attach', reference, '--thread', thread], 'worktree attach')
    return validateWorktreeMembershipReceipt(attached, thread, reference)
  }

  async worktreeDetach(reference, thread) {
    const detached = await this.command(['worktree', 'detach', reference, '--thread', thread], 'worktree detach')
    return validateWorktreeDetachmentReceipt(detached, thread, reference)
  }

  async spawnWorktreeMount({ reference, directory, onExit }) {
    const executable = await this.resolve()
    return spawnMountProcess({
      executable,
      args: ['--json', 'worktree', 'mount', reference, directory, '--existing-checkout'],
      name: 'worktree mount',
      parseReady: (line) => {
        const result = JSON.parse(line)
        if (!isJsonObject(result)) {
          throw new Error('Invalid checkout attachment receipt; saved records remain queued')
        }
        const failure = commandErrorFromEnvelope(result.error, 'worktree mount')
        if (failure) throw failure
        validateAttachmentReceipt(result, directory)
        return { reference: result.reference, directory: result.directory }
      },
      onExit,
    })
  }

  async spawnThreadMount({ locator, owner, join = false, onExit }) {
    const executable = await this.resolve()
    const args = ['--json', 'thread', 'mount', locator, '--owner', owner, ...(join ? ['--join'] : [])]
    return spawnMountProcess({
      executable,
      args,
      name: 'thread mount',
      parseReady: (line) => parseThreadMount(line, owner),
      onExit,
    })
  }

  async spawnThreadWatch({ reference, externalId, participate = true, ownerPid, onEvent, onError, onExit }) {
    const executable = await this.resolve()
    const args = [
      '--json',
      'thread',
      'watch',
      reference,
      ...(externalId ? ['--source', SOURCE, '--external-id', externalId] : []),
      ...(participate ? ['--participate', PRODUCER_NAME] : []),
      ...(ownerPid ? ['--owner-pid', String(ownerPid)] : []),
    ]
    const child = spawn(executable, args, {
      env: { ...process.env, ...INTEGRATION_ENV },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stderr = ''
    let stopped = false
    let pending = ''

    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000)
    })

    child.stdout.on('data', (chunk) => {
      pending += chunk.toString('utf8')
      if (pending.length > MAX_WATCH_LINE) {
        onError?.(new Error('Delta watch event exceeds the 16 MiB line limit'))
        void stop()
        return
      }
      let idx
      while ((idx = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, idx)
        pending = pending.slice(idx + 1)
        if (!line.trim()) continue
        try {
          const event = parseWatchEvent(line)
          if (event?.type === 'error') {
            onError?.(event.error)
          } else if (event) {
            onEvent?.(event)
          }
        } catch (error) {
          onError?.(error)
        }
      }
    })

    child.on('error', (error) => {
      if (!stopped) onError?.(error)
    })

    const exitPromise = new Promise((resolve) => {
      child.on('close', (code, signal) => {
        const info = { code, signal, stderr, stopped }
        onExit?.(info)
        resolve(info)
      })
    })

    const stop = async () => {
      if (stopped) return exitPromise
      stopped = true
      try {
        child.kill('SIGTERM')
      } catch {}
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
      }, 4000)
      timer.unref()
      try {
        return await exitPromise
      } finally {
        clearTimeout(timer)
      }
    }

    return { child, stop, exitPromise }
  }

  async checkUpdate() {
    const executable = await this.resolve()
    const result = await runRawProcess(executable, ['update', '--check', '--json'], { timeoutMs: 15_000 })
    if (result.exitCode !== 0 && !result.stdout.trim().startsWith('{')) {
      throw new Error(result.stderr.trim() || `delta update --check exited ${result.exitCode}`)
    }
    return parseInstallUpdate(result.stdout)
  }

  async runUpdate() {
    const executable = await this.resolve()
    const result = await runRawProcess(executable, ['update', '--json'], { timeoutMs: 600_000 })
    if (result.exitCode !== 0 && !result.stdout.trim().startsWith('{')) {
      throw new Error(result.stderr.trim() || `delta update exited ${result.exitCode}`)
    }
    const parsed = parseInstallUpdate(result.stdout)
    if (parsed.status === 'updated') this.resetCache()
    return parsed
  }
}

async function spawnMountProcess({ executable, args, name, parseReady, onExit }) {
  const child = spawn(executable, args, {
    env: { ...process.env, ...INTEGRATION_ENV },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let stderr = ''
  let stopped = false
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000)
  })

  const exitPromise = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      const info = { code, signal, stderr, stopped }
      if (!stopped) onExit?.(info)
      resolve(info)
    })
  })

  const stop = async () => {
    if (stopped) return exitPromise
    stopped = true
    try {
      child.kill('SIGTERM')
    } catch {}
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
    }, 8000)
    timer.unref()
    try {
      return await exitPromise
    } finally {
      clearTimeout(timer)
    }
  }

  const ready = await new Promise((resolve, reject) => {
    let settled = false
    const rl = readline.createInterface({ input: child.stdout })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      rl.close()
      void stop()
      reject(new DeltaCommandError('timeout', `${name} timed out waiting for readiness`, { retryable: true }))
    }, MOUNT_TIMEOUT_MS)

    const fail = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rl.close()
      void stop()
      reject(error)
    }

    rl.on('line', (line) => {
      if (settled || !line.trim()) return
      try {
        const parsed = parseReady(line)
        settled = true
        clearTimeout(timer)
        rl.close()
        child.stdout.resume()
        resolve(parsed)
      } catch (error) {
        fail(error)
      }
    })

    child.on('error', (error) => {
      fail(
        new DeltaCommandError('process_failed', `${name}: cannot run Delta CLI (${errorText(error)})`, {
          retryable: true,
        }),
      )
    })

    child.on('close', (code, signal) => {
      if (settled) return
      fail(
        new DeltaCommandError(
          'process_failed',
          `${name} exited before ready (${code ?? signal ?? 'unknown'}): ${stderr.trim() || 'no output'}`,
          { retryable: true },
        ),
      )
    })
  })

  return { ready, child, stop, exitPromise }
}
