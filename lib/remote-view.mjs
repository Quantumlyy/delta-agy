/**
 * Watch stream view and persistent delivery ledger for remote Delta activity.
 *
 * Maintains an ordered view of items (honoring `after_id` with unresolved predecessor
 * retention) and comments, tracks what Antigravity has already been shown via SHA-256
 * fingerprints so reconnects never repeat messages, and renders unseen remote items
 * and `<comments>` blocks for injection at `PreInvocation`.
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { conversationText, isJsonObject, jsonText, middleTruncate, sha256Hex, singleLine, sliceSafe } from './json.mjs'
import { safeFileName } from './paths.mjs'

export const THOUGHT_KIND = 'agent_thought'
export const OMITTED = 'omitted'
export const THOUGHT = 'thought'
export const INHERITED = 'inherited'

const SECTION_LIMIT = 8_000
const ROW_LIMIT = 24_000
const TOOL_LINE_LIMIT = 200
const DEFAULT_SNAPSHOT_BUDGET = 400_000

export function commentKey(id) {
  return `comment:${id}`
}

export function keyedComment(key) {
  return key.startsWith('comment:') ? key.slice('comment:'.length) : undefined
}

function itemText(item) {
  return typeof item.content?.text === 'string' ? item.content.text : undefined
}

export function itemAuthor(item) {
  const name = conversationText(item.author?.name ?? '').trim()
  if (name) return name
  return item.kind === 'user_message' ? 'Someone in Delta' : 'Delta agent'
}

function commentCreator(comment) {
  return conversationText(comment.author?.name ?? '').trim() || (comment.agent ? 'Delta agent' : 'Someone in Delta')
}

export function commentAuthor(comment) {
  const creator = commentCreator(comment)
  const others = (comment.co_authors ?? [])
    .map((p) => conversationText(p.name ?? '').trim())
    .filter(Boolean)
  return [creator, ...others.filter((name) => name !== creator)].join(', ')
}

function clipForModel(text, limit, thread) {
  if (text.length <= limit) return text
  const kept = sliceSafe(text, limit)
  return (
    `${kept}\n[… ${text.length - kept.length} more characters not shown. Read the full text with ` +
    `\`delta thread show ${thread} --format messages --messages 1-20\` (or the delta_read_thread MCP tool).]`
  )
}

function escapeMarkup(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function commentContextLines(target) {
  if (target?.kind !== 'file') return []
  return target.regions.flatMap((region) => {
    const mark = region.status === 'added' ? '+' : region.status === 'deleted' ? '-' : ' '
    return conversationText(region.text)
      .split('\n')
      .map((line, idx) => `${region.first_line + idx} ${mark} ${line}`)
  })
}

export function itemFingerprint(item) {
  return sha256Hex({ kind: item.kind, content: item.content }, 8)
}

export function commentFingerprint(comment, target) {
  const shown = target?.kind === 'transcript' ? { ...target, item_id: null } : target ?? null
  return sha256Hex({ text: comment.text, target: shown, chain: comment.chain, routed_to: comment.routed_to }, 8)
}

export function renderItem(item, thread, edited = false) {
  if (item.kind === 'unknown' || item.kind === THOUGHT_KIND) return undefined
  const clip = (text, limit) => clipForModel(text, limit, thread)
  let label
  let body

  if (item.kind === 'tool_call') {
    const tool = item.content
    const name = [tool.title, tool.name].find((v) => typeof v === 'string' && v.trim()) ?? 'tool'
    label = `tool call ${middleTruncate(singleLine(String(name)), TOOL_LINE_LIMIT)}${typeof tool.status === 'string' ? ` (${tool.status})` : ''}`
    const sections = []
    if (tool.rawInput !== undefined) sections.push(`Input: ${clip(jsonText(tool.rawInput), 2_000)}`)
    for (const entry of Array.isArray(tool.content) ? tool.content.filter(isJsonObject) : []) {
      if (entry.type === 'diff') {
        const paths = (Array.isArray(entry.changes) ? entry.changes : []).flatMap((change) =>
          isJsonObject(change) && typeof change.path === 'string' ? [change.path] : [],
        )
        const patch = isJsonObject(entry.patch) && typeof entry.patch.text === 'string' ? entry.patch.text : ''
        sections.push(`Changed ${paths.join(', ') || 'a file'}:\n${clip(patch, SECTION_LIMIT)}`)
      } else if (entry.type === 'terminal') {
        sections.push(`Terminal ${entry.terminalId ?? ''}`.trim())
      } else if (entry.type === 'content') {
        const block = entry.content
        sections.push(
          clip(isJsonObject(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : jsonText(block), SECTION_LIMIT),
        )
      }
    }
    if (tool.rawOutput !== undefined && tool.rawOutput !== null) {
      sections.push(`Output:\n${clip(jsonText(tool.rawOutput), SECTION_LIMIT)}`)
    }
    body = sections.join('\n')
  } else {
    label = item.kind.replace(/_/g, ' ')
    const text = itemText(item)
    const details = Object.fromEntries(
      Object.entries(item.content).filter(([key]) => text === undefined || key !== 'text'),
    )
    body = [text, Object.keys(details).length ? clip(jsonText(details), SECTION_LIMIT) : undefined]
      .filter((part) => part !== undefined)
      .join('\n')
  }

  body = conversationText(body).trim()
  if (!body) return undefined
  const header = edited
    ? `[Delta] ${itemAuthor(item)} changed an earlier ${label} (item ${item.id}); it now reads:`
    : `[Delta] ${itemAuthor(item)}, ${label} (item ${item.id}):`
  return clip(`${header}\n${body}`, ROW_LIMIT)
}

export function renderComment(comment, target, thread, edited = false, parent = undefined) {
  const text = conversationText(comment.text).trim()
  if (!text) return undefined
  const author = commentAuthor(comment)
  const isReply = comment.chain !== comment.id
  const label = isReply ? 'reply to a comment' : 'comment'
  const header = edited
    ? `[Delta] ${author} changed an earlier ${label} (comment ${comment.id}); it now reads:`
    : `[Delta] ${author}, ${label} (comment ${comment.id}):`
  const lines = [header]
  if (comment.routed_to) {
    lines.push(`It was sent to the Delta subthread ${comment.routed_to}, not to you.`)
  }
  lines.push('<comments>')
  if (target?.kind === 'file') {
    lines.push(`  <file>${escapeMarkup(target.path)}</file>`)
    const context = commentContextLines(target).join('\n')
    if (context) {
      lines.push('  <context>', clipForModel(escapeMarkup(context), SECTION_LIMIT, thread), '  </context>')
    }
    if (target.selected) {
      lines.push(`  <selected>${escapeMarkup(clipForModel(target.selected, SECTION_LIMIT, thread))}</selected>`)
    }
  } else if (target?.kind === 'transcript' && target.quote.trim()) {
    lines.push(
      `  <context><quote>${escapeMarkup(clipForModel(conversationText(target.quote).trim(), SECTION_LIMIT, thread))}</quote></context>`,
    )
  }
  const answered = isReply && parent ? conversationText(parent.text).trim() : ''
  if (answered) {
    lines.push(
      `  <comment from="${escapeMarkup(commentAuthor(parent))}">${escapeMarkup(clipForModel(answered, SECTION_LIMIT, thread))}</comment>`,
    )
  }
  lines.push(`  <comment from="${escapeMarkup(author)}">${escapeMarkup(text)}</comment>`, '</comments>')
  return clipForModel(lines.join('\n'), ROW_LIMIT, thread)
}

export function omittedItemsRow(count, thread) {
  return (
    `[Delta] ${count} earlier item${count === 1 ? '' : 's'} of this shared thread (messages, tool calls and comments) ` +
    `${count === 1 ? 'was' : 'were'} left out of your context to save room; the newest ones follow. ` +
    `Read them with \`delta thread show ${thread} --format messages --messages 1-20\` (or the delta_read_thread MCP tool).`
  )
}

export function removedItemRow(id, item) {
  return `[Delta] An earlier item (item ${id})${item ? ` from ${itemAuthor(item)}` : ''} was removed from the shared thread; disregard it.`
}

export function removedCommentRow(id, comment) {
  return `[Delta] An earlier comment (comment ${id})${comment ? ` from ${commentAuthor(comment)}` : ''} was withdrawn from the shared thread; disregard it.`
}

/**
 * Order items by `after_id`, preserving relative arrival order for ties and keeping
 * items whose predecessor has not arrived yet attached deterministically at the tail.
 */
export function orderByAfterId(itemsMap) {
  const byPredecessor = new Map()
  const roots = []
  for (const item of itemsMap.values()) {
    if (item.after_id === null || !itemsMap.has(item.after_id)) {
      if (item.after_id === null) roots.push(item)
    } else {
      let children = byPredecessor.get(item.after_id)
      if (!children) {
        children = []
        byPredecessor.set(item.after_id, children)
      }
      children.push(item)
    }
  }

  const ordered = []
  const visited = new Set()
  const visit = (item) => {
    if (visited.has(item.id)) return
    visited.add(item.id)
    ordered.push(item)
    for (const next of byPredecessor.get(item.id) ?? []) {
      visit(next)
    }
  }

  for (const root of roots) visit(root)
  // Append items with unresolved `after_id` predecessors (and any cycles) in arrival order.
  for (const item of itemsMap.values()) {
    if (!visited.has(item.id)) visit(item)
  }
  return ordered
}

/** Append-only key-value ledger recording what Antigravity has already been shown. */
export class SavedLedger {
  constructor(thread, filePath, items = new Map()) {
    this.thread = thread
    this.filePath = filePath
    this.items = items
    this.unsaved = []
  }

  static async open(sessionDir, thread) {
    const filePath = path.join(sessionDir, `ledger-${safeFileName(thread)}.tsv`)
    const items = new Map()
    try {
      const content = await readFile(filePath, 'utf8')
      for (const line of content.split('\n')) {
        if (!line) continue
        const tab = line.indexOf('\t')
        if (tab <= 0) continue
        const key = line.slice(0, tab)
        const val = line.slice(tab + 1)
        if (val) items.set(key, val)
        else items.delete(key)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    return new SavedLedger(thread, filePath, items)
  }

  shown(id) {
    return this.items.get(id)
  }

  ids() {
    return [...this.items.keys()]
  }

  set(id, shown) {
    if (this.items.get(id) === shown) return
    this.items.set(id, shown)
    this.unsaved.push([id, shown])
  }

  forget(id) {
    if (this.items.delete(id)) this.unsaved.push([id, ''])
  }

  async save() {
    if (!this.unsaved.length) return
    const batch = this.unsaved
    this.unsaved = []
    const payload = batch.map(([k, v]) => `${k.replace(/[\t\n]/g, ' ')}\t${v.replace(/[\t\n]/g, ' ')}\n`).join('')
    try {
      await mkdir(path.dirname(this.filePath), { recursive: true })
      await appendFile(this.filePath, payload, 'utf8')
    } catch (error) {
      this.unsaved = [...batch, ...this.unsaved]
      throw error
    }
  }
}

export class RemoteView {
  constructor(thread, ledger, budget = DEFAULT_SNAPSHOT_BUDGET) {
    this.thread = thread
    this.ledger = ledger
    this.budget = budget
    this.items = new Map()
    this.comments = new Map()
    this.snapshotDone = false
    this.unsettled = new Map()
    this.omitted = new Set()
    this.omitting = []
  }

  reset() {
    this.items.clear()
    this.comments.clear()
    this.unsettled.clear()
    this.omitted.clear()
    this.omitting = []
    this.snapshotDone = false
  }

  upsert(item) {
    this.items.set(item.id, item)
    this._mark(item.id, { removed: false, quiet: !this.snapshotDone })
  }

  appendText(id, text) {
    const existing = this.items.get(id)
    if (!existing) throw new Error('Delta appended text to an unknown item')
    const updated = { ...existing, content: { ...existing.content, text: (itemText(existing) ?? '') + text } }
    this.upsert(updated)
    return updated
  }

  remove(id) {
    const last = this.items.get(id)
    this.items.delete(id)
    this._mark(id, { removed: true, last, quiet: false })
  }

  upsertComment(comment) {
    this.comments.set(comment.id, comment)
    this._mark(commentKey(comment.id), { removed: false, quiet: !this.snapshotDone })
  }

  removeComment(id) {
    const last = this.comments.get(id)
    this.comments.delete(id)
    this._mark(commentKey(id), { removed: true, last, quiet: false })
  }

  commentParent(comment) {
    return comment.after_id === null ? undefined : this.comments.get(comment.after_id)
  }

  commentTarget(comment) {
    return comment.chain === comment.id ? comment.target : this.comments.get(comment.chain)?.target
  }

  _mark(key, entry) {
    const prev = this.unsettled.get(key)
    const quiet = prev ? prev.quiet && entry.quiet : entry.quiet
    this.unsettled.delete(key)
    this.unsettled.set(key, { ...entry, quiet })
  }

  endSnapshot() {
    this.snapshotDone = true
    // Re-order snapshot items by `after_id` before budgeting.
    const orderedItems = orderByAfterId(this.items)
    const orderedUnsettled = new Map()
    for (const item of orderedItems) {
      if (this.unsettled.has(item.id)) orderedUnsettled.set(item.id, this.unsettled.get(item.id))
    }
    for (const [key, change] of this.unsettled.entries()) {
      if (!orderedUnsettled.has(key)) orderedUnsettled.set(key, change)
    }
    this.unsettled = orderedUnsettled

    const unseen = []
    for (const [id, change] of this.unsettled.entries()) {
      if (!change.quiet || this.ledger.shown(id) !== undefined) continue
      const cid = keyedComment(id)
      if (cid !== undefined) {
        const comment = this.comments.get(cid)
        const text = comment && renderComment(comment, this.commentTarget(comment), this.thread, false, this.commentParent(comment))
        if (text) unseen.push({ id, text })
        continue
      }
      const item = this.items.get(id)
      if (!item || item.open || item.kind === THOUGHT_KIND) continue
      const text = renderItem(item, this.thread)
      if (text) unseen.push({ id, text })
    }

    let used = 0
    let kept = unseen.length
    while (kept > 0 && (kept === unseen.length || used + unseen[kept - 1].text.length <= this.budget)) {
      used += unseen[--kept].text.length
    }
    this.omitting = unseen.slice(0, kept).map((entry) => entry.id)
    this.omitted = new Set(this.omitting)

    for (const id of this.ledger.ids()) {
      const cid = keyedComment(id)
      if (cid === undefined ? !this.items.has(id) : !this.comments.has(cid)) {
        this._mark(id, { removed: true, quiet: false })
      }
    }
  }

  /** Drain all currently settled remote rows ready to inject into Antigravity. */
  drainPendingRows() {
    if (!this.snapshotDone) return []
    const rows = []

    if (this.omitting.length) {
      const omits = this.omitting
      this.omitting = []
      rows.push({
        id: 'delta:omitted',
        text: omittedItemsRow(omits.length, this.thread),
        omits,
      })
    }

    for (const [id, change] of [...this.unsettled.entries()]) {
      const known = this.ledger.shown(id)
      const cid = keyedComment(id)

      if (known === OMITTED || known === THOUGHT || known === INHERITED || this.omitted.has(id)) {
        this.unsettled.delete(id)
        if (change.removed) this.ledger.forget(id)
        continue
      }

      if (cid !== undefined) {
        this.unsettled.delete(id)
        const comment = change.removed ? undefined : this.comments.get(cid)
        if (!comment) {
          if (change.removed && known !== undefined) {
            rows.push({ id, text: removedCommentRow(cid, change.last) })
          }
          continue
        }
        const target = this.commentTarget(comment)
        const fp = commentFingerprint(comment, target)
        if (fp === known) continue
        const text = renderComment(comment, target, this.thread, known !== undefined, this.commentParent(comment))
        if (text) rows.push({ id, text, fingerprint: fp })
        continue
      }

      const item = change.removed ? undefined : this.items.get(id)
      if (!item) {
        this.unsettled.delete(id)
        if (change.removed && known !== undefined) {
          rows.push({ id, text: removedItemRow(id, change.last) })
        }
        continue
      }
      // Keep open streaming items unsettled until closed (`open: false`).
      if (item.open) continue
      this.unsettled.delete(id)

      if (item.kind === THOUGHT_KIND) {
        this.ledger.set(id, THOUGHT)
        continue
      }

      const fp = itemFingerprint(item)
      if (fp === known) continue
      const text = renderItem(item, this.thread, known !== undefined)
      if (text) rows.push({ id, text, fingerprint: fp })
    }

    return rows
  }

  commitRow(row) {
    for (const omittedId of row.omits ?? []) {
      this.ledger.set(omittedId, OMITTED)
    }
    if (row.id === 'delta:omitted') return
    if (row.fingerprint) this.ledger.set(row.id, row.fingerprint)
    else this.ledger.forget(row.id)
  }
}
