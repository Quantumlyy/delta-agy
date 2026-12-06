import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { orderByAfterId, RemoteView, SavedLedger } from '../lib/remote-view.mjs'

test('orderByAfterId orders chains and retains unresolved predecessors deterministically', () => {
  const map = new Map([
    ['i3', { id: 'i3', after_id: 'i2' }],
    ['i1', { id: 'i1', after_id: null }],
    ['orphan', { id: 'orphan', after_id: 'missing' }],
    ['i2', { id: 'i2', after_id: 'i1' }],
  ])
  const ordered = orderByAfterId(map).map((i) => i.id)
  assert.deepEqual(ordered, ['i1', 'i2', 'i3', 'orphan'])
})

test('RemoteView + SavedLedger deduplicates across reconnects, streams appends, and renders comments', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delta-agy-ledger-'))
  try {
    const ledger = await SavedLedger.open(dir, 'thread_1')
    const view = new RemoteView('thread_1', ledger)

    // Open streaming item + closed user message + file comment.
    view.upsert({
      id: 'item_1',
      kind: 'user_message',
      after_id: null,
      turn_id: 't1',
      author: { user_id: 'u1', name: 'Ada' },
      created_at: 1000,
      open: false,
      content: { text: 'Can you check parser.ts?' },
    })
    view.upsert({
      id: 'item_2',
      kind: 'agent_message',
      after_id: 'item_1',
      turn_id: 't1',
      author: { user_id: null, name: 'Claude Code' },
      created_at: 1001,
      open: true,
      content: { text: 'Checking' },
    })
    view.upsertComment({
      id: 'c1',
      chain: 'c1',
      after_id: null,
      delivered_with: 'item_1',
      routed_to: null,
      author: { user_id: 'u1', name: 'Ada' },
      co_authors: [],
      agent: false,
      created_at: 1002,
      text: 'Watch out for null input here',
      target: {
        kind: 'file',
        worktree: null,
        path: 'src/parser.ts',
        view: 'diff',
        selected: 'parse(input)',
        regions: [{ first_line: 10, last_line: 11, status: 'added', text: 'parse(input)' }],
      },
    })
    view.endSnapshot()

    const firstPass = view.drainPendingRows()
    // Open item_2 stays held; item_1 and comment c1 settle.
    assert.equal(firstPass.length, 2)
    assert.match(firstPass[0].text, /\[Delta\] Ada, user message \(item item_1\):/)
    assert.match(firstPass[1].text, /<file>src\/parser\.ts<\/file>/)
    assert.match(firstPass[1].text, /Watch out for null input here/)

    for (const row of firstPass) view.commitRow(row)
    await ledger.save()

    // Stream text onto open item_2 then close it.
    view.appendText('item_2', ' now.')
    view.upsert({ ...view.items.get('item_2'), open: false })
    const secondPass = view.drainPendingRows()
    assert.equal(secondPass.length, 1)
    assert.match(secondPass[0].text, /Checking now\./)
    view.commitRow(secondPass[0])
    await ledger.save()

    // Reconnect with a fresh SavedLedger from disk: unchanged items must not repeat.
    const reloaded = await SavedLedger.open(dir, 'thread_1')
    const view2 = new RemoteView('thread_1', reloaded)
    view2.upsert({
      id: 'item_1',
      kind: 'user_message',
      after_id: null,
      turn_id: 't1',
      author: { user_id: 'u1', name: 'Ada' },
      created_at: 1000,
      open: false,
      content: { text: 'Can you check parser.ts? (edited)' },
    })
    view2.upsertComment({
      id: 'c1',
      chain: 'c1',
      after_id: null,
      delivered_with: 'item_1',
      routed_to: null,
      author: { user_id: 'u1', name: 'Ada' },
      co_authors: [],
      agent: false,
      created_at: 1002,
      text: 'Watch out for null input here',
      target: {
        kind: 'file',
        worktree: null,
        path: 'src/parser.ts',
        view: 'diff',
        selected: 'parse(input)',
        regions: [{ first_line: 10, last_line: 11, status: 'added', text: 'parse(input)' }],
      },
    })
    // item_2 is absent on reconnect -> should emit a removal row.
    view2.endSnapshot()

    const reconnectPass = view2.drainPendingRows()
    assert.equal(reconnectPass.length, 2)
    assert.ok(reconnectPass.some((r) => /changed an earlier user message/.test(r.text)))
    assert.ok(reconnectPass.some((r) => /item_2.*was removed/.test(r.text)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
