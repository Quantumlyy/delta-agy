/**
 * Durable JSONL outbox enforcing Delta's sequence, turn-association,
 * partial-batch receipt, and idempotent retry invariants.
 *
 * Each record is written atomically as `<sequence>.jsonl` (temp file + rename)
 * before delivery and deleted only after Delta confirms its receipt.
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { safeFileName } from './paths.mjs'
import { parseAppendReceipt } from './protocol.mjs'

export const MAX_RECORD_BYTES = 16 * 1024 * 1024
export const MAX_BATCH_BYTES = 2_000_000
export const OUTBOX_CLEANUP_BATCH = 64

export function acknowledgedPrefix(stdout, thread, records) {
  let count = 0
  const fenced = []
  const text = String(stdout ?? '').trim()
  if (!text) return { count: 0, fenced }
  for (const answer of text.split('\n')) {
    const expected = records[count]
    if (!expected) break
    try {
      const receipt = parseAppendReceipt(answer, thread, expected.sequence)
      if (receipt.turn_sequence !== (expected.turnSequence ?? null)) break
      if (receipt.disposition === 'fenced' && receipt.turn_sequence !== null) {
        fenced.push(receipt.turn_sequence)
      }
    } catch {
      break
    }
    count++
  }
  return { count, fenced }
}

export function appendBatch(batch, line) {
  const bytes = Buffer.byteLength(line, 'utf8')
  if (batch.count && batch.bytes + bytes > MAX_BATCH_BYTES) return undefined
  return { input: batch.input + line, bytes: batch.bytes + bytes, count: batch.count + 1 }
}

export function pendingRecordTurn(line, sequence) {
  const record = JSON.parse(line)
  const invalid = () => new Error(`invalid pending record ${sequence}; sharing paused without changing its record`)
  if (
    !record ||
    line !== `${JSON.stringify(record)}\n` ||
    record.schemaVersion !== 1 ||
    record.sequence !== sequence ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1
  ) {
    throw invalid()
  }
  const keys = Object.keys(record).sort().join()
  if (keys === 'schemaVersion,sequence,summary,turnSequence') {
    if (
      !record.summary ||
      Array.isArray(record.summary) ||
      typeof record.summary.turnSummary !== 'string' ||
      typeof record.summary.sourceVersion !== 'string' ||
      !Number.isSafeInteger(record.turnSequence) ||
      record.turnSequence < 1 ||
      record.turnSequence >= sequence
    ) {
      throw invalid()
    }
    return record.turnSequence
  }
  if (
    !['schemaVersion,sequence,update', 'schemaVersion,sequence,turnSequence,update'].includes(keys) ||
    !record.update ||
    Array.isArray(record.update) ||
    typeof record.update.sessionUpdate !== 'string'
  ) {
    throw invalid()
  }
  const turnSequence = record.turnSequence
  if (
    turnSequence !== undefined &&
    (!Number.isSafeInteger(turnSequence) ||
      turnSequence < 1 ||
      (turnSequence >= sequence &&
        !(
          turnSequence === sequence &&
          record.update.sessionUpdate === 'state_update' &&
          record.update.state === 'running'
        )))
  ) {
    throw invalid()
  }
  return turnSequence
}

export function acknowledgedOutboxFiles(directory, acknowledged, entries) {
  if (!Number.isSafeInteger(acknowledged) || acknowledged < 0) {
    throw new Error('Invalid acknowledged outbox sequence')
  }
  return entries.flatMap((entry) => {
    const name = typeof entry === 'string' ? entry : entry.name
    const isFile = typeof entry === 'string' ? true : entry.isFile() && !entry.isSymbolicLink()
    const match = /^([1-9][0-9]*)\.jsonl$/.exec(name)
    if (!match || !isFile) return []
    const sequence = Number(match[1])
    return Number.isSafeInteger(sequence) && sequence <= acknowledged ? [path.join(directory, name)] : []
  })
}

export function pendingCount(binding) {
  return Math.max(0, (binding?.next ?? 1) - 1 - (binding?.acknowledged ?? 0))
}

export class OutboxStore {
  constructor(baseDir) {
    this.baseDir = baseDir
  }

  folderPath(folderId) {
    return path.join(this.baseDir, safeFileName(folderId))
  }

  async stage(folderId, binding, body) {
    // Delta rejects plan_update records outside an active turn.
    if (body.update?.sessionUpdate === 'plan_update' && body.turnSequence === undefined) {
      return binding
    }
    const sequence = binding.next
    const payload = { schemaVersion: 1, sequence }
    if (body.turnSequence !== undefined) payload.turnSequence = body.turnSequence
    if (body.update !== undefined) payload.update = body.update
    if (body.summary !== undefined) payload.summary = body.summary

    const line = `${JSON.stringify(payload)}\n`
    if (Buffer.byteLength(line, 'utf8') > MAX_RECORD_BYTES) {
      throw new Error(`record ${sequence} exceeds Delta's 16 MiB JSONL limit; sharing paused`)
    }

    const dir = this.folderPath(folderId)
    await mkdir(dir, { recursive: true })
    const target = path.join(dir, `${sequence}.jsonl`)
    const tmp = `${target}.${process.pid}.tmp`
    await writeFile(tmp, line, 'utf8')
    await rename(tmp, target)
    binding.next = sequence + 1
    return binding
  }

  async readRecord(folderId, sequence) {
    const target = path.join(this.folderPath(folderId), `${sequence}.jsonl`)
    try {
      return await readFile(target, 'utf8')
    } catch (error) {
      throw new Error(`outbox record ${sequence} is missing on disk; sharing paused`, { cause: error })
    }
  }

  async collectBatch(folderId, frontier) {
    const records = []
    let collected = { input: '', bytes: 0, count: 0 }
    for (let sequence = frontier.acknowledged + 1; sequence < frontier.next; sequence++) {
      const line = await this.readRecord(folderId, sequence)
      const turnSequence = pendingRecordTurn(line, sequence)
      const next = appendBatch(collected, line)
      if (!next) break
      collected = next
      records.push({ sequence, turnSequence })
      if (collected.bytes >= MAX_BATCH_BYTES) break
    }
    return { records, input: collected.input, bytes: collected.bytes }
  }

  async cleanupAcknowledged(folderId, acknowledged) {
    if (acknowledged < 1) return 0
    const dir = this.folderPath(folderId)
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return 0
      throw error
    }
    const files = acknowledgedOutboxFiles(dir, acknowledged, entries)
    await Promise.all(files.map((file) => rm(file, { force: true })))
    return files.length
  }
}
