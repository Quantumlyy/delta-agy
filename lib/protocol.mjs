/**
 * Delta CLI wire protocol types, parsers, validators, error classification,
 * retry policy, and contract version gates (contract versions 8 through 13).
 */
import {
  conversationWebLink,
  isFiniteNumber,
  isJsonObject,
  isNonEmptyString,
  isOneOf,
  isSafeInteger,
} from './json.mjs'
import { samePath } from './paths.mjs'

export const SOURCE = 'antigravity'
export const PRODUCER_NAME = 'Antigravity'
export const INTEGRATION_ENV = Object.freeze({ DELTA_CLI_INTEGRATION: 'antigravity' })

export const PLUGIN_CONTRACT_MIN = 8
export const PLUGIN_CONTRACT_MAX = 13
export const CHILD_CONTRACT_VERSION = 7
export const TURN_ANNOTATION_CONTRACT_VERSION = 10
export const CAPTURE_CONTRACT_VERSION = 11
export const FORK_CONTRACT_VERSION = 13

export const DASHBOARD_URL = 'https://dashboard.zed.dev'

export class DeltaCommandError extends Error {
  constructor(code, message, hints = {}, reason = undefined) {
    super(message)
    this.name = 'DeltaCommandError'
    this.code = code
    this.hints = hints
    this.reason = reason
  }
}

export class ContractRefusalError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ContractRefusalError'
  }
}

export class AccessRequiredError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'AccessRequiredError'
    this.details = details
  }
}

export class CheckoutUnavailableError extends Error {
  constructor(message, summary, syncStopped = false) {
    super(message)
    this.name = 'CheckoutUnavailableError'
    this.summary = summary
    this.syncStopped = syncStopped
  }
}

export class JoinNotReadyError extends Error {
  constructor(message) {
    super(message)
    this.name = 'JoinNotReadyError'
  }
}

export class DeltaSendError extends Error {
  constructor(reason, willRetry) {
    super(`Couldn't send message to Delta: ${reason}`)
    this.name = 'DeltaSendError'
    this.reason = reason
    this.willRetry = willRetry
  }
}

export function commandErrorFromEnvelope(error, name) {
  if (!isJsonObject(error) || typeof error.code !== 'string' || typeof error.message !== 'string') {
    return undefined
  }
  const reason = isNonEmptyString(error.reason) ? error.reason : undefined
  const label = reason && reason !== error.code ? `${error.code} (${reason})` : error.code
  const hints = {}
  if (typeof error.retryable === 'boolean') hints.retryable = error.retryable
  if (isFiniteNumber(error.retry_after_ms) && error.retry_after_ms >= 0) {
    hints.retryAfterMs = error.retry_after_ms
  }
  return new DeltaCommandError(error.code, `${name ? `${name}: ` : ''}${label}: ${error.message}`, hints, reason)
}

export function envelopeError(value, name) {
  return isJsonObject(value) ? commandErrorFromEnvelope(value.error, name) : undefined
}

const LOCAL_FAILURE_CLASSES = {
  process_failed: 'transient',
  timeout: 'transient',
  process_refused: 'permanent',
  command_failed: 'permanent',
  invalid_acknowledgment: 'permanent',
}

export function classifyCommandFailure(error) {
  if (!(error instanceof DeltaCommandError)) return 'permanent'
  if (error.hints?.retryable !== undefined) return error.hints.retryable ? 'transient' : 'permanent'
  return LOCAL_FAILURE_CLASSES[error.code] ?? 'permanent'
}

export function permanentFailureAdvice(code, automatic = false, reason = undefined) {
  if (code === 'organization_mismatch' || reason === 'organization_mismatch') {
    return "This thread already syncs to a different Delta team, so who can see it can't change"
  }
  if (['not_visible', 'organization_not_member', 'authentication_required', 'wrong_account'].includes(code)) {
    return 'Check your Delta sign-in and access to this thread'
  }
  if (code === 'organization_required') {
    return 'Find your team with `/delta-org list`, then select it with `/delta-org switch <ID>`'
  }
  if (code === 'not_shared') {
    return automatic
      ? "This repository hasn't finished setting up syncing with Delta"
      : 'Share the thread with /delta-share'
  }
  if (code === 'invalid_reference') return 'Fix the thread, worktree, path, or producer reference'
  if (['invalid_record', 'invalid_acknowledgment'].includes(code)) {
    return "This Delta version can't record this message. Update Delta, or report a plugin bug"
  }
  if (code === 'sequence_gap') {
    return "Delta's record of this session is out of step with the plugin's outbox. Restore the matching Delta account store or start a new Antigravity conversation; do not reset the sequence"
  }
  if (code === 'history_reset') {
    return "Delta replaced this thread's history while this session's records were being sent"
  }
  if (code === 'reload_required') {
    return 'Choose Fork & Restore or Discard for the rejected local changes (or run `delta thread fork` then `delta thread discard --force`), then retry'
  }
  if (code === 'checkout_inactive') return 'Mount the checkout again'
  if (code === 'incompatible_app') return 'Update Delta, or restart it when the CLI and app builds differ'
  if (code === 'invalid_invocation') {
    return "The plugin and Delta CLI versions don't match; update the plugin or Delta so they do"
  }
  if (code === 'process_failed' || code === 'timeout') {
    return 'Check that the Delta CLI runs on this machine, then retry sharing'
  }
  return 'Fix the cause'
}

export const MAX_LOCAL_PROCESS_RETRIES = 5

export function deliveryFailure(state, error, verificationPaused) {
  const transient = classifyCommandFailure(error) !== 'permanent'
  const localProcessFailure =
    error.hints?.retryable === undefined &&
    (error.code === 'process_failed' || error.code === 'timeout')
  const exhausted = localProcessFailure && (state.retryAttempts ?? 0) >= MAX_LOCAL_PROCESS_RETRIES
  const retry = transient && !exhausted
  const notice = `${retry}:${error.code}`
  return {
    retry,
    pause: verificationPaused ? 'verification' : 'delivery',
    show: state.deliveryNotice !== notice,
    state: { deliveryNotice: notice },
  }
}

export function deliveryRetryDelay(attempt, retryAfterMs = 0) {
  const backoff = Math.min(30_000, 2000 * 2 ** Math.min(attempt, 4))
  return Math.min(Math.max(retryAfterMs, backoff), 300_000)
}

export function reconnectDelay(attempt) {
  return Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))
}

export function checkResult(result, name) {
  if (result.isStdoutTruncated || result.isStderrTruncated) {
    throw new Error(`${name}: Delta CLI output truncated; no acknowledgment assumed`)
  }
  let data
  try {
    data = JSON.parse(result.stdout.trim())
  } catch {
    data = undefined
  }
  if (!isJsonObject(data)) {
    throw new Error(
      `${name}: expected JSON from a current Delta CLI; install matching Delta CLI and app builds (${result.stderr.trim() || `exit ${result.exitCode}`})`,
    )
  }
  if (result.exitCode !== 0 || data.error) {
    throw (
      commandErrorFromEnvelope(data.error, name) ??
      new DeltaCommandError('process_failed', `${name}: ${result.stderr.trim() || `exit ${result.exitCode}`}`)
    )
  }
  return data
}

export function appendFailure(stdout, stderr, exitCode) {
  for (const line of String(stdout ?? '').trim().split('\n').reverse()) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      const failure = commandErrorFromEnvelope(parsed?.error)
      if (failure) return failure
    } catch {
      // Ignore non-JSON lines while scanning for an error envelope.
    }
  }
  return new DeltaCommandError('process_failed', String(stderr ?? '').trim() || `append exited ${exitCode ?? 'abnormally'}`)
}

export function parseThreadContract(line) {
  let result
  try {
    result = JSON.parse(line)
  } catch {
    throw new Error('Unexpected thread contract; use matching CLI and plugin builds')
  }
  const failure = envelopeError(result)
  if (failure) throw failure
  if (
    !isJsonObject(result) ||
    result.operation !== 'contract' ||
    !isSafeInteger(result.min) ||
    !isSafeInteger(result.max) ||
    result.min < 0 ||
    result.max < result.min
  ) {
    throw new Error('Unexpected thread contract; use matching CLI and plugin builds')
  }
  return { operation: 'contract', min: result.min, max: result.max }
}

export function contractRefusal(range) {
  if (!range || range.max < PLUGIN_CONTRACT_MIN) {
    return 'This Delta is too old for this plugin. Update Delta to continue'
  }
  if (range.min > PLUGIN_CONTRACT_MAX) {
    return 'This Delta is newer than this plugin. Update the Delta plugin to continue'
  }
  return undefined
}

export function contractVersion(range) {
  return Math.min(range.max, PLUGIN_CONTRACT_MAX)
}

function validTurn(value) {
  return (
    isJsonObject(value) &&
    isSafeInteger(value.sequence) &&
    value.sequence > 0 &&
    isOneOf(value.status, ['running', 'finished', 'superseded'])
  )
}

function validUser(user) {
  return (
    isJsonObject(user) &&
    (user.user_id === null || isNonEmptyString(user.user_id)) &&
    (user.name === null || typeof user.name === 'string') &&
    (user.actor_id === undefined || isNonEmptyString(user.actor_id))
  )
}

function validProducer(value) {
  return (
    value === null ||
    (isJsonObject(value) &&
      isNonEmptyString(value.source) &&
      isNonEmptyString(value.external_id) &&
      isSafeInteger(value.next_sequence) &&
      value.next_sequence >= 1 &&
      (value.actor_id === undefined || value.actor_id === null || isNonEmptyString(value.actor_id)) &&
      (value.turn === null || validTurn(value.turn)))
  )
}

function validErrorObject(error) {
  return (
    isJsonObject(error) &&
    typeof error.code === 'string' &&
    (error.reason === undefined || typeof error.reason === 'string') &&
    typeof error.message === 'string' &&
    (error.retryable === undefined || typeof error.retryable === 'boolean')
  )
}

function validUpload(value) {
  return (
    isJsonObject(value) &&
    isOneOf(value.state, ['queued', 'uploading', 'uploaded', 'failed']) &&
    (value.organization_id === null || isNonEmptyString(value.organization_id)) &&
    (value.error === null || validErrorObject(value.error))
  )
}

function validWorktrees(value) {
  if (!isJsonObject(value)) return false
  if (value.status === 'unavailable') return validErrorObject(value.error)
  return (
    value.status === 'available' &&
    Array.isArray(value.items) &&
    value.items.every(
      (worktree) =>
        isJsonObject(worktree) &&
        isNonEmptyString(worktree.reference) &&
        Array.isArray(worktree.checkouts) &&
        worktree.checkouts.every(
          (checkout) =>
            isJsonObject(checkout) &&
            isNonEmptyString(checkout.directory) &&
            isOneOf(checkout.state, ['attached', 'inactive', 'detached', 'missing']) &&
            (checkout.active === undefined || typeof checkout.active === 'boolean'),
        ),
    )
  )
}

export function parseThreadStatus(line) {
  const status = JSON.parse(line)
  const failure = envelopeError(status)
  if (failure) throw failure
  if (
    isJsonObject(status) &&
    status.operation === 'status' &&
    isNonEmptyString(status.thread_id) &&
    (status.url === null || isNonEmptyString(status.url)) &&
    (status.title === null || typeof status.title === 'string') &&
    isJsonObject(status.access) &&
    isOneOf(status.access.state, ['local_only', 'granted']) &&
    (status.access.is_owner === null || typeof status.access.is_owner === 'boolean') &&
    (status.visibility === null || isOneOf(status.visibility, ['private', 'organization', 'unlisted'])) &&
    (status.upload === null || validUpload(status.upload)) &&
    validWorktrees(status.worktrees) &&
    validProducer(status.producer)
  ) {
    return status
  }
  throw new Error('Unexpected thread status; use matching CLI and plugin builds')
}

export function parseAppendReceipt(line, thread, sequence) {
  const ack = JSON.parse(line)
  if (
    !isJsonObject(ack) ||
    ack.thread_id !== thread ||
    ack.sequence !== sequence ||
    !isSafeInteger(ack.next_sequence) ||
    ack.next_sequence <= sequence ||
    typeof ack.duplicate !== 'boolean' ||
    !isNonEmptyString(ack.version) ||
    ack.operation !== 'appended' ||
    !isOneOf(ack.disposition, ['recorded', 'fenced', 'duplicate']) ||
    !(
      ack.turn_sequence === null ||
      (isSafeInteger(ack.turn_sequence) && ack.turn_sequence > 0 && ack.turn_sequence <= sequence)
    )
  ) {
    throw new Error('Invalid thread acknowledgment; no delivery assumed')
  }
  return ack
}

function validMount(tree) {
  return (
    isJsonObject(tree) &&
    isNonEmptyString(tree.reference) &&
    isNonEmptyString(tree.name) &&
    isNonEmptyString(tree.directory) &&
    isNonEmptyString(tree.state)
  )
}

export function parseThreadMount(line, owner) {
  const result = JSON.parse(line)
  const failure = envelopeError(result)
  if (failure) throw failure
  if (
    !isJsonObject(result) ||
    result.operation !== 'mounted' ||
    !isNonEmptyString(result.thread_id) ||
    result.owner !== owner ||
    !isNonEmptyString(result.directory) ||
    !Array.isArray(result.worktrees) ||
    !result.worktrees.every(validMount)
  ) {
    throw new Error('Unexpected thread mount result; use matching CLI and plugin builds')
  }
  return {
    thread_id: result.thread_id,
    owner,
    directory: result.directory,
    worktrees: result.worktrees.map((tree) => ({
      reference: tree.reference,
      name: tree.name,
      directory: tree.directory,
      state: tree.state,
    })),
  }
}

export function parseThreadFork(stdout) {
  let result
  try {
    result = JSON.parse(stdout)
  } catch {
    throw new Error('Unexpected thread fork result; use matching CLI and plugin builds')
  }
  const failure = envelopeError(result)
  if (failure) throw failure
  if (!isJsonObject(result) || !isNonEmptyString(result.thread_id)) {
    throw new Error('Unexpected thread fork result; use matching CLI and plugin builds')
  }
  return { thread_id: result.thread_id }
}

function validItem(item) {
  return (
    isJsonObject(item) &&
    isNonEmptyString(item.id) &&
    isNonEmptyString(item.kind) &&
    (item.after_id === null || isNonEmptyString(item.after_id)) &&
    (item.turn_id === null || isNonEmptyString(item.turn_id)) &&
    (item.author === null || validUser(item.author)) &&
    (item.created_at === null || isFiniteNumber(item.created_at)) &&
    typeof item.open === 'boolean' &&
    isJsonObject(item.content)
  )
}

function validChild(child) {
  return (
    isJsonObject(child) &&
    isNonEmptyString(child.thread_id) &&
    isNonEmptyString(child.kind) &&
    typeof child.name === 'string' &&
    isNonEmptyString(child.status) &&
    isNonEmptyString(child.reference)
  )
}

function validCommentTarget(target) {
  if (!isJsonObject(target)) return false
  if (target.kind === 'transcript') {
    return (target.item_id === null || isNonEmptyString(target.item_id)) && typeof target.quote === 'string'
  }
  if (target.kind === 'file') {
    return (
      typeof target.path === 'string' &&
      typeof target.view === 'string' &&
      (target.worktree === null || isNonEmptyString(target.worktree)) &&
      (target.selected === null || typeof target.selected === 'string') &&
      Array.isArray(target.regions) &&
      target.regions.every(
        (region) =>
          isJsonObject(region) &&
          isSafeInteger(region.first_line) &&
          isSafeInteger(region.last_line) &&
          typeof region.status === 'string' &&
          typeof region.text === 'string',
      )
    )
  }
  return typeof target.kind === 'string'
}

function validComment(comment) {
  return (
    isJsonObject(comment) &&
    isNonEmptyString(comment.id) &&
    isNonEmptyString(comment.chain) &&
    isNonEmptyString(comment.delivered_with) &&
    (comment.after_id === null || isNonEmptyString(comment.after_id)) &&
    (comment.routed_to === null || isNonEmptyString(comment.routed_to)) &&
    validUser(comment.author) &&
    Array.isArray(comment.co_authors) &&
    comment.co_authors.every(validUser) &&
    typeof comment.agent === 'boolean' &&
    (comment.created_at === null || isFiniteNumber(comment.created_at)) &&
    typeof comment.text === 'string' &&
    (comment.target === null || validCommentTarget(comment.target))
  )
}

export function parseWatchEvent(line) {
  const event = JSON.parse(line)
  if (!isJsonObject(event)) {
    throw new Error('Unexpected thread watch event; use matching CLI and plugin builds')
  }
  const failure = commandErrorFromEnvelope(event.error)
  if (failure) return { type: 'error', error: failure }

  switch (event.type) {
    case 'ready':
      if (isNonEmptyString(event.thread_id) && validProducer(event.producer)) {
        return { type: 'ready', thread_id: event.thread_id, producer: event.producer }
      }
      break
    case 'item':
      if (validItem(event.item)) return { type: 'item', item: event.item }
      break
    case 'item.append':
      if (isNonEmptyString(event.id) && typeof event.text === 'string') {
        return { type: 'item.append', id: event.id, text: event.text }
      }
      break
    case 'remove':
      if (isNonEmptyString(event.id)) return { type: 'remove', id: event.id }
      break
    case 'live':
      return { type: 'live' }
    case 'turn':
      if (
        isOneOf(event.state, ['idle', 'running']) &&
        (event.turn_id === null || isNonEmptyString(event.turn_id)) &&
        (event.user === null || validUser(event.user))
      ) {
        return { type: 'turn', state: event.state, turn_id: event.turn_id, user: event.user }
      }
      break
    case 'producer.turn':
      if (validTurn(event)) {
        return { type: 'producer.turn', sequence: event.sequence, status: event.status }
      }
      break
    case 'presence':
      if (Array.isArray(event.users) && event.users.every(validUser)) {
        return { type: 'presence', users: event.users }
      }
      break
    case 'children':
      if (Array.isArray(event.children) && event.children.every(validChild)) {
        return {
          type: 'children',
          children: event.children.map((c) => ({
            thread_id: c.thread_id,
            reference: c.reference,
            kind: c.kind,
            name: c.name,
            status: c.status,
          })),
        }
      }
      break
    case 'child':
      if (validChild(event.child)) {
        return {
          type: 'child',
          child: {
            thread_id: event.child.thread_id,
            reference: event.child.reference,
            kind: event.child.kind,
            name: event.child.name,
            status: event.child.status,
          },
        }
      }
      break
    case 'child.remove':
      if (isNonEmptyString(event.thread_id)) return { type: 'child.remove', thread_id: event.thread_id }
      break
    case 'worktrees':
      if (
        Array.isArray(event.worktrees) &&
        event.worktrees.every(
          (t) => isJsonObject(t) && isNonEmptyString(t.reference) && typeof t.name === 'string',
        )
      ) {
        return {
          type: 'worktrees',
          worktrees: event.worktrees.map((t) => ({ reference: t.reference, name: t.name })),
        }
      }
      break
    case 'comment':
      if (validComment(event.comment)) return { type: 'comment', comment: event.comment }
      break
    case 'comment.remove':
      if (isNonEmptyString(event.id)) return { type: 'comment.remove', id: event.id }
      break
    default:
      if (typeof event.type === 'string') return undefined
  }
  throw new Error('Unexpected thread watch event; use matching CLI and plugin builds')
}

export function worktreeHistory(reference) {
  return String(reference).replace(/^delta:\/\/worktree\//, '').split('#')[0]
}

export function validateCreationReceipt(created) {
  if (
    created.operation !== 'created' ||
    !isNonEmptyString(created.thread_id) ||
    typeof created.created !== 'boolean'
  ) {
    throw new Error('Invalid thread creation receipt; retry the same session without resetting its outbox')
  }
  return created
}

export function validateWorktreeCreationReceipt(created) {
  if (
    created.operation !== 'created' ||
    !isNonEmptyString(created.worktree_id) ||
    created.reference !== created.worktree_id
  ) {
    throw new Error('Invalid worktree creation receipt; the checkout was not attached')
  }
  return created
}

export function validateWorktreeMembershipReceipt(attached, thread, reference) {
  if (
    attached.operation !== 'attached' ||
    attached.thread_id !== thread ||
    typeof attached.reference !== 'string' ||
    worktreeHistory(attached.reference) !== worktreeHistory(reference)
  ) {
    throw new Error('Invalid worktree membership receipt; the session was not activated')
  }
  return attached
}

export function validateWorktreeDetachmentReceipt(detached, thread, reference) {
  if (
    detached.operation !== 'detached' ||
    detached.thread_id !== thread ||
    typeof detached.reference !== 'string' ||
    worktreeHistory(detached.reference) !== worktreeHistory(reference)
  ) {
    throw new Error('Invalid worktree detachment receipt; the checkout may still be attached')
  }
  return detached
}

export function validateAttachmentReceipt(attached, directory) {
  if (
    attached.operation !== 'mounted' ||
    typeof attached.reference !== 'string' ||
    !attached.reference.trim() ||
    typeof attached.directory !== 'string' ||
    !samePath(attached.directory, directory)
  ) {
    throw new Error('Invalid checkout attachment receipt; saved records remain queued')
  }
  return attached
}

export function validatePublicationReceipt(shared, thread) {
  if (
    shared.operation !== 'shared' ||
    shared.thread_id !== thread ||
    typeof shared.url !== 'string' ||
    !conversationWebLink(shared.url)
  ) {
    throw new Error('Invalid publication receipt; saved records remain queued')
  }
  return shared
}

export function validateUnshareReceipt(unshared, thread) {
  if (
    unshared.operation !== 'unshared' ||
    unshared.thread_id !== thread ||
    unshared.visibility !== 'private'
  ) {
    throw new Error("Invalid unshare receipt; check this thread's visibility in Delta and retry /delta-unshare")
  }
  return unshared
}

export function localWorktreesAt(listed, directory) {
  if (listed.operation !== 'listed' || !Array.isArray(listed.worktrees)) {
    throw new Error('Unexpected worktree list result; the checkout was not attached')
  }
  return listed.worktrees.flatMap((worktree) =>
    isJsonObject(worktree) &&
    typeof worktree.reference === 'string' &&
    Array.isArray(worktree.directories) &&
    worktree.directories.some(
      (entry) => isJsonObject(entry) && typeof entry.directory === 'string' && samePath(entry.directory, directory),
    )
      ? [worktree.reference]
      : [],
  )
}

export function managedCheckoutAt(listed, directory) {
  if (listed.operation !== 'listed' || !Array.isArray(listed.worktrees)) {
    throw new Error('Unexpected worktree list result; Delta could not say whose checkout this is')
  }
  if (!Array.isArray(listed.managed_checkouts)) return { kind: 'unknown' }
  for (const entry of listed.managed_checkouts) {
    if (!isJsonObject(entry) || typeof entry.directory !== 'string' || !samePath(entry.directory, directory)) {
      continue
    }
    if (!isNonEmptyString(entry.reference)) {
      throw new Error('Delta listed a managed checkout without its worktree reference')
    }
    return {
      kind: 'managed',
      reference: entry.reference,
      ...(isNonEmptyString(entry.thread_id) ? { thread: entry.thread_id } : {}),
    }
  }
  return { kind: 'none' }
}

export function checkoutStillSyncing(listed, directory) {
  if (listed.operation !== 'listed' || !Array.isArray(listed.worktrees)) {
    throw new Error('Unexpected worktree list result; the checkout may still be syncing')
  }
  return listed.worktrees.some(
    (worktree) =>
      isJsonObject(worktree) &&
      Array.isArray(worktree.directories) &&
      worktree.directories.some(
        (entry) =>
          isJsonObject(entry) &&
          typeof entry.directory === 'string' &&
          samePath(entry.directory, directory) &&
          (entry.state === 'mounted' || entry.state === 'restoring'),
      ),
  )
}

export function validateThreadFrontier(ready, binding) {
  if (binding.thread && binding.thread !== ready.thread_id) {
    throw new Error('Delta returned a different conversation; the existing binding was preserved')
  }
  if (
    !ready.producer ||
    ready.producer.source !== SOURCE ||
    ready.producer.external_id !== (binding.producer ?? binding.session)
  ) {
    throw new Error('Delta returned a different or missing Antigravity producer; the existing binding was preserved')
  }
  if (ready.producer.next_sequence <= binding.acknowledged) {
    throw new Error(
      'Delta has lost acknowledged client history. Restore the matching account store or start a new Antigravity conversation; do not reset the sequence.',
    )
  }
  if (ready.producer.next_sequence > binding.next) {
    throw new Error(
      'Delta is ahead of this Antigravity outbox. Restore the matching producer state; do not reuse sequence numbers.',
    )
  }
}

export function validateThreadCheckout(state, binding) {
  if (state.access.state !== 'granted' && !(binding.autoUpload && state.access.state === 'local_only')) {
    throw new Error('The thread has no authenticated shared access; run /delta-share to explicitly publish it')
  }
  if (state.worktrees.status === 'unavailable') {
    const failure = commandErrorFromEnvelope(state.worktrees.error, 'Delta checkout inspection unavailable')
    if (!failure) throw new Error('Unexpected thread status; use matching CLI and plugin builds')
    throw failure
  }
  const { checkout: directory, checkoutReference: reference } = binding
  const unavailable = (problem, action, syncStopped = false) => {
    const advice = binding.autoUpload ? 'Delta checks again on your next prompt' : action
    const sentence = (folder) => {
      const text = problem(folder)
      return `${text[0].toUpperCase()}${text.slice(1)}. ${advice}`
    }
    return new CheckoutUnavailableError(sentence(directory ?? 'this folder'), sentence('this folder'), syncStopped)
  }
  if (directory === undefined || reference === undefined) {
    throw unavailable(() => 'this session has no checkout attached to its Delta thread', 'Run /delta-share to attach one')
  }
  const here = state.worktrees.items.flatMap((worktree) =>
    worktree.checkouts
      .filter((checkout) => samePath(checkout.directory, directory))
      .map((checkout) => ({ ...checkout, reference: worktree.reference })),
  )
  const recorded = here.filter((checkout) => worktreeHistory(checkout.reference) === worktreeHistory(reference))
  const matches = recorded.filter(
    (checkout) =>
      (checkout.state === 'attached' && checkout.active !== false) ||
      (checkout.state === 'detached' && checkout.active === true),
  )
  if (matches.length === 1) return { directory: matches[0].directory, reference: matches[0].reference }
  if (matches.length > 1) {
    throw unavailable(
      (folder) => `Delta has several records of ${folder} in this thread`,
      'This is unexpected; please report it to the Delta team',
    )
  }
  if (!recorded.length) {
    if (here.length) {
      throw unavailable(
        (folder) => `Delta now tracks ${folder} as a different worktree than the one this session attached`,
        'Run /delta-share to attach the current one',
      )
    }
    throw unavailable((folder) => `Delta has no record of ${folder} in this thread`, 'Run /delta-share to attach it again')
  }
  if (recorded.some((checkout) => checkout.state === 'missing')) {
    throw unavailable(
      (folder) => `${folder} no longer exists`,
      'Restore it, or run /delta-share from the folder you work in now',
    )
  }
  if (recorded.some((checkout) => checkout.state === 'detached')) {
    throw unavailable(
      (folder) => `${folder} is attached to a different Delta thread`,
      'Run /delta-share to attach it to this one',
    )
  }
  throw unavailable((folder) => `Delta is no longer syncing ${folder}`, 'Run /delta-share to sync it again', true)
}

export function validateJoinedMounts(state, mounts) {
  if (state.access.state !== 'granted') {
    throw new Error('Access to the joined thread is not granted; check your Delta sign-in and thread access')
  }
  if (state.worktrees.status === 'unavailable') {
    const failure = commandErrorFromEnvelope(state.worktrees.error, 'Delta checkout inspection unavailable')
    if (!failure) throw new Error('Unexpected thread status; use matching CLI and plugin builds')
    throw failure
  }
  const items = state.worktrees.items
  for (const mount of mounts) {
    const ready = items.some(
      (tree) =>
        worktreeHistory(tree.reference) === worktreeHistory(mount.reference) &&
        tree.checkouts.some(
          (checkout) =>
            samePath(checkout.directory, mount.directory) &&
            checkout.active === true &&
            ['attached', 'detached'].includes(checkout.state),
        ),
    )
    if (!ready) {
      throw new JoinNotReadyError(
        `The worktree "${mount.name}" is not mounted at ${mount.directory} yet. Wait for Delta to finish mounting it, or run /delta-join with this thread's link to mount it again`,
      )
    }
  }
}

export function organizationsFrom(result) {
  const failure = commandErrorFromEnvelope(result.error)
  if (failure) throw failure
  if (
    !Array.isArray(result.organizations) ||
    !result.organizations.every(
      (org) =>
        isJsonObject(org) &&
        isNonEmptyString(org.id) &&
        typeof org.name === 'string' &&
        typeof org.current === 'boolean',
    )
  ) {
    throw new Error('Unexpected organization list; use matching CLI and plugin builds')
  }
  return result.organizations.map((org) => ({
    id: org.id,
    name: org.name,
    current: !!org.current,
    ...(typeof org.personal === 'boolean' ? { personal: org.personal } : {}),
  }))
}

export function createdOrganizationFrom(result) {
  const failure = commandErrorFromEnvelope(result.error)
  if (failure) throw failure
  const org = result.organization
  if (
    result.operation !== 'created' ||
    !isJsonObject(org) ||
    !isNonEmptyString(org.id) ||
    typeof org.name !== 'string'
  ) {
    throw new Error('Unexpected organization creation result; use matching CLI and plugin builds')
  }
  return { id: org.id, name: org.name, current: !!org.current }
}

export function inviteResultsFrom(result) {
  const failure = commandErrorFromEnvelope(result.error)
  if (failure) throw failure
  if (
    result.operation !== 'invited' ||
    !Array.isArray(result.results) ||
    !result.results.every(
      (entry) =>
        isJsonObject(entry) && typeof entry.email === 'string' && isOneOf(entry.status, ['invited', 'failed']),
    )
  ) {
    throw new Error('Unexpected invitation result; use matching CLI and plugin builds')
  }
  return result.results.map((entry) =>
    entry.status === 'invited'
      ? { email: entry.email, invited: true }
      : { email: entry.email, invited: false, message: String(entry.message ?? entry.reason ?? 'failed') },
  )
}

export function threadInvitationsFrom(result, thread) {
  const results = inviteResultsFrom(result)
  if (result.thread_id !== thread || typeof result.url !== 'string' || !conversationWebLink(result.url)) {
    throw new Error('Unexpected invitation result; use matching CLI and plugin builds')
  }
  return { url: result.url, results }
}

export function invitationSummary(results, target) {
  const invited = results.filter((r) => r.invited).map((r) => r.email)
  const failed = results.flatMap((r) => (r.invited ? [] : [`${r.email} (${r.message})`]))
  return [
    invited.length ? `Invited ${invited.join(', ')} to ${target}.` : '',
    failed.length ? `Couldn't invite ${failed.join(', ')}.` : '',
  ]
    .filter(Boolean)
    .join(' ')
}

export function isPersonalOrganization(organization, login) {
  return organization.personal ?? (Boolean(login) && organization.name === `${login}'s Organization`)
}

export function remoteRefusal(remotes, command) {
  if (!remotes) return undefined
  if (!remotes.length) {
    return `This repository has no Git remote, and Delta needs one to sync it. Add a remote and push to it, then run ${command} again`
  }
  if (remotes.length > 1 && !remotes.includes('origin')) {
    return `Delta can't sync this repository because it has several Git remotes (${remotes.join(', ')}) and none is named origin, so Delta can't tell which one is the repository. Rename the one you push to: git remote rename <name> origin. Then run ${command} again`
  }
  return undefined
}

export function emailsIn(text) {
  return [...new Set(String(text ?? '').split(/[\s,;]+/).filter((word) => /^[^@\s]+@[^@\s]+$/.test(word)))]
}

export function membersUrl(organizationId) {
  return `${DASHBOARD_URL}/${organizationId}/members`
}

export function parseInstallUpdate(stdout) {
  const value = JSON.parse(stdout)
  const failure = commandErrorFromEnvelope(value?.error, 'update')
  if (failure) throw failure
  if (
    value?.schema_version !== 1 ||
    typeof value.can_install !== 'boolean' ||
    !['up_to_date', 'update_available', 'updated', 'install_ready', 'unsupported'].includes(value.status) ||
    typeof value.current_version !== 'string' ||
    !value.current_version ||
    !(value.latest_version === null || (typeof value.latest_version === 'string' && value.latest_version)) ||
    !['dev', 'trunk', 'stable'].includes(value.channel) ||
    typeof value.message !== 'string' ||
    (['update_available', 'updated', 'install_ready'].includes(value.status) && !value.latest_version) ||
    (value.restart_required !== undefined && typeof value.restart_required !== 'boolean') ||
    (value.status === 'install_ready' &&
      (value.can_install !== true ||
        !Array.isArray(value.install_argv) ||
        !value.install_argv.length ||
        !value.install_argv.every((part) => typeof part === 'string' && part)))
  ) {
    throw new Error('Unexpected Delta update response. Update Delta manually from https://delta.dev.')
  }
  return {
    status: value.status,
    currentVersion: value.current_version,
    latestVersion: value.latest_version,
    message: value.message,
    canInstall: value.can_install,
    ...(value.status === 'updated' && value.restart_required !== undefined
      ? { restartRequired: value.restart_required }
      : {}),
    ...(value.status === 'install_ready' ? { installArgv: value.install_argv } : {}),
  }
}
