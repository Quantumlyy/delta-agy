import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildEditDiff } from '../lib/diff.mjs'
import { capturesEdits, EditCaptureTracker } from '../lib/edit-capture.mjs'
import { DeltaCommandError } from '../lib/protocol.mjs'
import { StateStore } from '../lib/state.mjs'
import {
  exportTranscriptUpdates,
  extractSubagentConversationId,
  extractUserPromptText,
  planUpdateFromArgs,
  toolInfo,
} from '../lib/transcript.mjs'

test('extractUserPromptText strips Antigravity framing and ignores [Delta] messages', () => {
  const wrapped =
    '<USER_REQUEST>\nFix the login bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-06\n</ADDITIONAL_METADATA>'
  assert.equal(extractUserPromptText(wrapped), 'Fix the login bug')
  assert.equal(extractUserPromptText('[Delta] Ada, user message (item 1):\nHello'), undefined)
  assert.equal(extractUserPromptText('<USER_REQUEST>\n[Delta] remote update\n</USER_REQUEST>'), undefined)
})

test('exportTranscriptUpdates translates Antigravity transcript_full.jsonl into ACP v2 records', () => {
  const steps = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\nAdd greeting\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      thinking: 'Let me inspect the file first.',
      tool_calls: [
        { name: 'read_file', args: { Path: '/repo/src/app.js', StartLine: 1, EndLine: 20 } },
        { name: 'update_steps', args: { steps: [{ title: 'Edit app.js', status: 'in_progress' }] } },
      ],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      content: 'Created At: 2026-12-06\nCompleted At: 2026-12-06\nconsole.log("hi")',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      content: 'OK',
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: 'Done! I inspected the file.',
    },
  ]

  const updates = exportTranscriptUpdates(steps, { root: '/repo', plans: true })
  assert.equal(updates[0].sessionUpdate, 'user_message')
  assert.equal(updates[0].content[0].text, 'Add greeting')
  assert.equal(updates[1].sessionUpdate, 'agent_thought')
  assert.equal(updates[2].sessionUpdate, 'tool_call_update')
  assert.equal(updates[2].title, 'Read src/app.js (1-20)')
  assert.equal(updates[2].kind, 'read')
  assert.equal(updates[3].sessionUpdate, 'plan_update')
  assert.equal(updates[3].plan.entries[0].content, 'Edit app.js')
  assert.equal(updates[4].sessionUpdate, 'tool_call_update')
  assert.equal(updates[4].status, 'completed')
  assert.equal(updates[4].rawOutput, 'console.log("hi")')
  assert.equal(updates[5].sessionUpdate, 'agent_message')
  assert.equal(updates[5].content[0].text, 'Done! I inspected the file.')
})

test('toolInfo, planUpdateFromArgs, and extractSubagentConversationId', () => {
  assert.deepEqual(toolInfo('run_command', { CommandLine: 'npm test' }, '/repo'), {
    title: 'npm test',
    kind: 'execute',
  })
  assert.deepEqual(toolInfo('edit_file', { Path: '/repo/a/b.ts' }, '/repo'), {
    title: 'Edit a/b.ts',
    kind: 'edit',
  })
  const plan = planUpdateFromArgs({
    steps: [
      { title: 'Step A', status: 'done' },
      { title: 'Step B', status: 'pending' },
    ],
  })
  assert.equal(plan.plan.entries[0].status, 'completed')
  assert.equal(plan.plan.entries[1].status, 'pending')

  assert.equal(
    extractSubagentConversationId('{"conversationId":"12345678-abcd-1234-abcd-1234567890ab"}'),
    '12345678-abcd-1234-abcd-1234567890ab',
  )
})

test('buildEditDiff produces valid unified git_patch for create and modify', () => {
  const created = buildEditDiff({
    filePath: '/repo/hello.txt',
    before: undefined,
    after: 'line 1\nline 2\n',
    root: '/repo',
  })
  assert.equal(created.length, 1)
  assert.equal(created[0].changes[0].operation, 'add')
  assert.match(created[0].patch.text, /new file mode 100644/)
  assert.match(created[0].patch.text, /\+line 1\n\+line 2/)

  const modified = buildEditDiff({
    filePath: '/repo/hello.txt',
    before: 'a\nb\nc\n',
    after: 'a\nB\nc\n',
    root: '/repo',
  })
  assert.equal(modified[0].changes[0].operation, 'modify')
  assert.match(modified[0].patch.text, /-b\n\+B/)
})

test('EditCaptureTracker sends thread capture start/stop for Agent Blame and buffers pre-thread edits', async () => {
  assert.equal(capturesEdits('edit_file'), true)
  assert.equal(capturesEdits('write_file'), true)
  assert.equal(capturesEdits('run_command'), true)
  assert.equal(capturesEdits('read_file'), false)

  const calls = []
  const fakeCli = {
    async threadCapture(call, action, at) {
      calls.push({ ...call, action, at })
    },
  }

  const repo = await mkdtemp(path.join(os.tmpdir(), 'delta-agy-blame-'))
  try {
    const targetFile = path.join(repo, 'demo.js')
    await writeFile(targetFile, 'const x = 1\n', 'utf8')

    const tracker = new EditCaptureTracker(fakeCli)

    // Pre-thread call (no reference yet) should buffer both start and stop until thread exists.
    await tracker.onPreToolUse({
      session: 's1',
      reference: undefined,
      externalId: 's1',
      toolCallId: 'tool_pre',
      toolName: 'edit_file',
      args: { Path: targetFile },
      contractVersion: 11,
    })
    await writeFile(targetFile, 'const x = 2\n', 'utf8')
    const diffs = await tracker.onPostToolUse({ toolCallId: 'tool_pre', error: '', root: repo })
    assert.equal(diffs.length, 1)
    assert.match(diffs[0].patch.text, /-const x = 1\n\+const x = 2/)
    assert.equal(calls.length, 0)

    tracker.flushPendingForSession('s1', 'thread_123')
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(calls.length, 2)
    assert.equal(calls[0].action, 'start')
    assert.equal(calls[1].action, 'stop')
    assert.equal(calls[0].reference, 'thread_123')
    assert.ok(calls[1].at >= calls[0].at)

    // Contract < 11 skips thread capture cleanly while still producing diffs.
    await tracker.onPreToolUse({
      session: 's2',
      reference: 'thread_old',
      externalId: 's2',
      toolCallId: 'tool_old',
      toolName: 'edit_file',
      args: { Path: targetFile },
      contractVersion: 8,
    })
    await tracker.onPostToolUse({ toolCallId: 'tool_old', error: '', root: repo })
    assert.equal(calls.length, 2)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('EditCaptureTracker surfaces permanent capture errors and stops repeating refused capture calls', async () => {
  let attempts = 0
  const errors = []
  const refusingCli = {
    async threadCapture() {
      attempts++
      throw new DeltaCommandError(
        'invalid_reference',
        'thread capture start: invalid_reference (invalid_identity): capture supports only the claude-code and pi sources',
        { retryable: false },
        'invalid_identity',
      )
    },
  }

  const tracker = new EditCaptureTracker(refusingCli, {
    onError: (info) => errors.push(info),
  })

  await tracker.onPreToolUse({
    session: 's-refused',
    reference: 'thread_1',
    externalId: 's-refused',
    toolCallId: 'call_1',
    toolName: 'run_command',
    args: { CommandLine: 'touch a' },
    contractVersion: 13,
  })
  await new Promise((r) => setTimeout(r, 20))

  const stats = tracker.statsFor('s-refused')
  assert.equal(attempts, 1)
  assert.equal(stats.failed, 1)
  assert.equal(stats.lastErrorCode, 'invalid_reference')
  assert.match(stats.disabledReason, /capture supports only/)
  assert.equal(errors[0].firstDisable, true)

  // Subsequent tool calls in the same session do not spam refused capture calls.
  await tracker.onPreToolUse({
    session: 's-refused',
    reference: 'thread_1',
    externalId: 's-refused',
    toolCallId: 'call_2',
    toolName: 'run_command',
    args: { CommandLine: 'touch b' },
    contractVersion: 13,
  })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(attempts, 1)
})

test('StateStore.resolveActiveContext isolates concurrent sessions across workspaces', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delta-agy-ctx-'))
  try {
    const store = new StateStore(dir)
    await store.recordActiveContext({
      conversationId: 'conv-a',
      cwd: '/tmp/workspace-a',
      transcriptPath: '/tmp/a/transcript.jsonl',
    })
    await store.recordActiveContext({
      conversationId: 'conv-b',
      cwd: '/tmp/workspace-b',
      transcriptPath: '/tmp/b/transcript.jsonl',
    })

    // Querying by cwd must never return a sibling workspace's latest conversation.
    const byCwdA = await store.resolveActiveContext({ cwd: '/tmp/workspace-a' })
    assert.equal(byCwdA.conversationId, 'conv-a')

    // Querying an unrecorded workspace by cwd returns undefined instead of leaking conv-b.
    const unknownCwd = await store.resolveActiveContext({ cwd: '/tmp/workspace-c' })
    assert.equal(unknownCwd, undefined)

    // Querying by an explicit unseen conversationId does not leak conv-b's cwd/transcript.
    const unseenConv = await store.resolveActiveContext({ conversationId: 'conv-c', cwd: '/tmp/workspace-c' })
    assert.equal(unseenConv.conversationId, 'conv-c')
    assert.equal(unseenConv.cwd, '/tmp/workspace-c')
    assert.equal(unseenConv.transcriptPath, '')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
