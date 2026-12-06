/**
 * Pure-JS unified `git_patch` generator for ACP v2 `tool_call_update` diff content.
 */
import { relativePath } from './paths.mjs'

const MAX_DIFF_BYTES = 512 * 1024
const MAX_DP_CELLS = 4_000_000

function splitLines(text) {
  if (!text) return []
  const normalized = text.replace(/\r\n/g, '\n')
  const trailingNewline = normalized.endsWith('\n')
  const parts = trailingNewline ? normalized.slice(0, -1).split('\n') : normalized.split('\n')
  return { lines: parts, trailingNewline }
}

/**
 * Compute line-level edit operations using LCS DP for moderate files,
 * falling back to common-prefix / common-suffix diffing on very large files.
 */
function diffLines(oldLines, newLines) {
  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const a = oldLines.slice(prefix, oldLines.length - suffix)
  const b = newLines.slice(prefix, newLines.length - suffix)
  const ops = []

  for (let i = 0; i < prefix; i++) ops.push({ type: ' ', line: oldLines[i] })

  if (a.length === 0) {
    for (const line of b) ops.push({ type: '+', line })
  } else if (b.length === 0) {
    for (const line of a) ops.push({ type: '-', line })
  } else if ((a.length + 1) * (b.length + 1) <= MAX_DP_CELLS) {
    const n = a.length
    const m = b.length
    const width = m + 1
    const dp = new Uint32Array((n + 1) * width)
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) dp[i * width + j] = dp[(i + 1) * width + (j + 1)] + 1
        else dp[i * width + j] = Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)])
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        ops.push({ type: ' ', line: a[i] })
        i++
        j++
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        ops.push({ type: '-', line: a[i] })
        i++
      } else {
        ops.push({ type: '+', line: b[j] })
        j++
      }
    }
    while (i < n) ops.push({ type: '-', line: a[i++] })
    while (j < m) ops.push({ type: '+', line: b[j++] })
  } else {
    for (const line of a) ops.push({ type: '-', line })
    for (const line of b) ops.push({ type: '+', line })
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i++) {
    ops.push({ type: ' ', line: oldLines[i] })
  }
  return ops
}

function buildHunks(ops, contextLines = 3) {
  const changedIndices = []
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== ' ') changedIndices.push(i)
  }
  if (!changedIndices.length) return []

  const ranges = []
  let start = Math.max(0, changedIndices[0] - contextLines)
  let end = Math.min(ops.length - 1, changedIndices[0] + contextLines)
  for (let k = 1; k < changedIndices.length; k++) {
    const nextStart = Math.max(0, changedIndices[k] - contextLines)
    const nextEnd = Math.min(ops.length - 1, changedIndices[k] + contextLines)
    if (nextStart <= end + 1) {
      end = Math.max(end, nextEnd)
    } else {
      ranges.push([start, end])
      start = nextStart
      end = nextEnd
    }
  }
  ranges.push([start, end])

  const hunks = []
  for (const [rStart, rEnd] of ranges) {
    let oldLine = 1
    let newLine = 1
    for (let i = 0; i < rStart; i++) {
      if (ops[i].type !== '+') oldLine++
      if (ops[i].type !== '-') newLine++
    }
    let oldCount = 0
    let newCount = 0
    const lines = []
    for (let i = rStart; i <= rEnd; i++) {
      const op = ops[i]
      if (op.type !== '+') oldCount++
      if (op.type !== '-') newCount++
      lines.push(`${op.type}${op.line}`)
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldLine - 1) : oldLine
    const newStart = newCount === 0 ? Math.max(0, newLine - 1) : newLine
    hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${lines.join('\n')}`)
  }
  return hunks
}

/**
 * Build an ACP v2 `diff` tool content block for a file edit or creation.
 * Returns `[]` if nothing changed or the path is invalid.
 */
export function buildEditDiff({ filePath, before, after, root }) {
  if (typeof filePath !== 'string' || !filePath || /[\r\n]/.test(filePath)) return []
  const isCreate = before === undefined
  const isDelete = after === undefined
  if (isCreate && isDelete) return []
  if (!isCreate && !isDelete && before === after) return []

  const operation = isCreate ? 'add' : isDelete ? 'delete' : 'modify'
  const change = { operation, path: filePath }
  const shown = relativePath(filePath, root) ?? filePath.replace(/^[\\/]+/, '').replace(/\\/g, '/')

  const beforeText = before ?? ''
  const afterText = after ?? ''
  if (Buffer.byteLength(beforeText, 'utf8') > MAX_DIFF_BYTES || Buffer.byteLength(afterText, 'utf8') > MAX_DIFF_BYTES) {
    return [{ type: 'diff', changes: [change] }]
  }

  const oldSplit = isCreate ? { lines: [] } : splitLines(beforeText)
  const newSplit = isDelete ? { lines: [] } : splitLines(afterText)
  const ops = diffLines(oldSplit.lines, newSplit.lines)
  const hunks = buildHunks(ops)
  if (!hunks.length) return [{ type: 'diff', changes: [change] }]

  const headerLines = [`diff --git a/${shown} b/${shown}`]
  if (operation === 'add') headerLines.push('new file mode 100644')
  if (operation === 'delete') headerLines.push('deleted file mode 100644')
  headerLines.push(`--- ${operation === 'add' ? '/dev/null' : `a/${shown}`}`)
  headerLines.push(`+++ ${operation === 'delete' ? '/dev/null' : `b/${shown}`}`)

  return [
    {
      type: 'diff',
      changes: [change],
      patch: {
        format: 'git_patch',
        text: `${headerLines.join('\n')}\n${hunks.join('\n')}\n`,
      },
    },
  ]
}
