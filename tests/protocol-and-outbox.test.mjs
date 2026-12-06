import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  acknowledgedPrefix,
  appendBatch,
  OutboxStore,
  pendingCount,
  pendingRecordTurn,
} from '../lib/outbox.mjs'
import {
  classifyCommandFailure,
  contractRefusal,
  contractVersion,
  DeltaCommandError,
  deliveryFailure,
  deliveryRetryDelay,
  parseAppendReceipt,
  parseThreadContract,
  parseThreadMount,
  parseThreadStatus,
  parseWatchEvent,
  remoteRefusal,
  validateThreadFrontier,
} from '../lib/protocol.mjs'

test('contract version parsing and compatibility checks', () => {
  const c8 = parseThreadContract('{"operation":"contract","min":8,"max":8}')
  assert.equal(contractRefusal(c8), undefined)
  assert.equal(contractVersion(c8), 8)

  const c13 = parseThreadContract('{"operation":"contract","min":8,"max":14}')
  assert.equal(contractRefusal(c13), undefined)
  assert.equal(contractVersion(c13), 13)

  assert.match(contractRefusal({ operation: 'contract', min: 5, max: 7 }), /too old/i)
  assert.match(contractRefusal({ operation: 'contract', min: 20, max: 21 }), /newer than this plugin/i)
  assert.match(contractRefusal(undefined), /too old/i)
})

test('parseThreadStatus, parseThreadMount, parseAppendReceipt, and parseWatchEvent', () => {
  const status = parseThreadStatus(
    JSON.stringify({
      operation: 'status',
      thread_id: 'thread_1',
      title: 'Test Thread',
      url: 'https://delta.dev/join/share_1',
      visibility: 'organization',
      upload: { state: 'uploaded', organization_id: null, error: null },
      access: { state: 'granted', is_owner: true },
      worktrees: { status: 'available', items: [] },
      producer: { source: 'antigravity', external_id: 'conv_1', actor_id: null, next_sequence: 3, turn: null },
    }),
  )
  assert.equal(status.thread_id, 'thread_1')
  validateThreadFrontier(status, { session: 'conv_1', thread: 'thread_1', next: 4, acknowledged: 2 })
  assert.throws(
    () => validateThreadFrontier(status, { session: 'conv_1', thread: 'thread_1', next: 3, acknowledged: 3 }),
    /lost acknowledged/,
  )

  const mounted = parseThreadMount(
    JSON.stringify({
      operation: 'mounted',
      thread_id: 'thread_1',
      owner: 'owner_1',
      directory: '/tmp/mount',
      worktrees: [{ reference: 'ref_1', name: 'repo', directory: '/tmp/mount/repo', state: 'mounted' }],
    }),
    'owner_1',
  )
  assert.equal(mounted.worktrees.length, 1)

  const receipt = parseAppendReceipt(
    JSON.stringify({
      operation: 'appended',
      thread_id: 'thread_1',
      sequence: 2,
      next_sequence: 3,
      duplicate: false,
      disposition: 'recorded',
      turn_sequence: 1,
      version: 'v2',
    }),
    'thread_1',
    2,
  )
  assert.equal(receipt.disposition, 'recorded')

  assert.equal(parseWatchEvent('{"type":"live"}').type, 'live')
  assert.equal(parseWatchEvent('{"type":"future_event_type","foo":1}'), undefined)
  const errEvt = parseWatchEvent(
    '{"error":{"code":"watch_reset","reason":"watch_reset","message":"reconnect","retryable":true}}',
  )
  assert.equal(errEvt.type, 'error')
  assert.equal(classifyCommandFailure(errEvt.error), 'transient')
})

test('error classification, retry policy, and git remote refusal', () => {
  const transient = new DeltaCommandError('app_unavailable', 'offline', { retryable: true, retryAfterMs: 5000 })
  assert.equal(classifyCommandFailure(transient), 'transient')
  assert.equal(deliveryRetryDelay(0, 5000), 5000)

  const local = new DeltaCommandError('process_failed', 'boom')
  assert.equal(deliveryFailure({ retryAttempts: 0 }, local, false).retry, true)
  assert.equal(deliveryFailure({ retryAttempts: 5 }, local, false).retry, false)

  assert.match(remoteRefusal([], '/delta-share'), /no Git remote/)
  assert.match(remoteRefusal(['upstream', 'fork'], '/delta-share'), /none is named origin/)
  assert.equal(remoteRefusal(['origin', 'upstream'], '/delta-share'), undefined)
})

test('outbox stages atomically, validates turnSequence invariants, matches partial batches, and cleans up', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delta-agy-outbox-'))
  try {
    const outbox = new OutboxStore(dir)
    const binding = { session: 'conv-1', next: 1, acknowledged: 0 }

    await outbox.stage('conv-1', binding, {
      turnSequence: 1,
      update: { sessionUpdate: 'state_update', state: 'running' },
    })
    await outbox.stage('conv-1', binding, {
      turnSequence: 1,
      update: { sessionUpdate: 'user_message', messageId: 'm1', content: [{ type: 'text', text: 'Hi' }] },
    })
    await outbox.stage('conv-1', binding, {
      turnSequence: 1,
      update: { sessionUpdate: 'state_update', state: 'idle' },
    })

    assert.equal(binding.next, 4)
    assert.equal(pendingCount(binding), 3)

    // plan_update outside a turn is skipped cleanly.
    await outbox.stage('conv-1', binding, {
      update: { sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'plan', entries: [] } },
    })
    assert.equal(binding.next, 4)

    const { records, input } = await outbox.collectBatch('conv-1', binding)
    assert.equal(records.length, 3)
    assert.equal(input.trim().split('\n').length, 3)

    // Partial batch: first recorded, second fenced, third missing.
    const stdout = [
      JSON.stringify({
        operation: 'appended',
        thread_id: 't1',
        sequence: 1,
        next_sequence: 2,
        duplicate: false,
        disposition: 'recorded',
        turn_sequence: 1,
        version: 'v1',
      }),
      JSON.stringify({
        operation: 'appended',
        thread_id: 't1',
        sequence: 2,
        next_sequence: 3,
        duplicate: false,
        disposition: 'fenced',
        turn_sequence: 1,
        version: 'v2',
      }),
    ].join('\n')

    const ack = acknowledgedPrefix(stdout, 't1', records)
    assert.equal(ack.count, 2)
    assert.deepEqual(ack.fenced, [1])

    const removed = await outbox.cleanupAcknowledged('conv-1', 2)
    assert.equal(removed, 2)
    const remaining = await readdir(outbox.folderPath('conv-1'))
    assert.deepEqual(remaining, ['3.jsonl'])

    // Turn validation rejects non-running update with turnSequence === sequence.
    assert.throws(
      () =>
        pendingRecordTurn(
          `${JSON.stringify({ schemaVersion: 1, sequence: 2, turnSequence: 2, update: { sessionUpdate: 'user_message' } })}\n`,
          2,
        ),
      /invalid pending record 2/,
    )

    // appendBatch enforces 2 MiB cap for non-empty batches.
    const small = appendBatch({ input: '', bytes: 0, count: 0 }, 'a'.repeat(1_500_000))
    assert.equal(small.count, 1)
    assert.equal(appendBatch(small, 'b'.repeat(600_000)), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
