import { createHash } from 'node:crypto'

export function isJsonObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

export function isSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

export function isOneOf(value, allowed) {
  return typeof value === 'string' && allowed.includes(value)
}

export function jsonText(value) {
  if (typeof value === 'string') return value
  try {
    const encoded = JSON.stringify(value)
    return encoded === undefined ? String(value) : encoded
  } catch {
    return String(value)
  }
}

export function errorText(error) {
  if (error instanceof Error) return error.message || error.name
  return typeof error === 'string' ? error : jsonText(error)
}

export function cutsSurrogatePair(text, index) {
  if (index <= 0 || index >= text.length) return false
  const prev = text.charCodeAt(index - 1)
  const next = text.charCodeAt(index)
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
}

export function sliceSafe(text, limit) {
  if (text.length <= limit) return text
  const end = cutsSurrogatePair(text, limit) ? limit - 1 : limit
  return text.slice(0, Math.max(0, end))
}

export function conversationText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
}

export function conversationWebLink(value) {
  if (typeof value !== 'string' || !value) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) return undefined
    if (url.username || url.password || url.href.length > 2048 || /[^\x21-\x7e]|@/.test(url.href)) return undefined
    return url.href
  } catch {
    return undefined
  }
}

export function sha256Hex(value, byteCount = 8) {
  const input = typeof value === 'string' ? value : JSON.stringify(value)
  return createHash('sha256').update(input).digest('hex').slice(0, byteCount * 2)
}

export function singleLine(text) {
  return conversationText(text).replace(/\s+/g, ' ').trim()
}

export function middleTruncate(text, width) {
  if (text.length <= width) return text
  if (width < 3) return ''
  let head = Math.floor((width - 1) * 0.4)
  let tail = width - 1 - head
  if (cutsSurrogatePair(text, head)) head--
  if (cutsSurrogatePair(text, text.length - tail)) tail--
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`
}
