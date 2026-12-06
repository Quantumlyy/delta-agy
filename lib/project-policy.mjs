/**
 * Shared `.delta/settings.json` repository policy.
 *
 * Uses the exact same schema and path as Delta App and Delta's Claude Code plugin
 * so a repository configured once works seamlessly across all coding agents.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { errorText, isJsonObject } from './json.mjs'
import { gitCommonDir } from './paths.mjs'

export const THREAD_MODES = Object.freeze(['manual', 'private', 'organization'])
export const EXCLUDE_ENTRY = '/.delta/settings.json'

export function policyPath(checkoutRoot) {
  return path.join(checkoutRoot, '.delta', 'settings.json')
}

export function readProjectPolicy(text) {
  if (text === undefined) {
    return { policy: { mode: 'manual', configured: false } }
  }
  let document
  try {
    document = JSON.parse(text)
  } catch (error) {
    return {
      malformed: true,
      policy: { mode: 'manual', configured: false, problem: `it is not valid JSON (${errorText(error)})` },
    }
  }
  if (!isJsonObject(document)) {
    return {
      malformed: true,
      policy: { mode: 'manual', configured: false, problem: 'it does not contain a JSON object' },
    }
  }
  const threads = document.threads
  if (threads === undefined) {
    return { document, policy: { mode: 'manual', configured: false } }
  }
  if (!isJsonObject(threads)) {
    return {
      document,
      policy: { mode: 'manual', configured: false, problem: 'its `threads` value is not an object' },
    }
  }
  const mode = threads.mode
  if (mode === undefined) {
    return { document, policy: { mode: 'manual', configured: false } }
  }
  if (typeof mode !== 'string' || !THREAD_MODES.includes(mode)) {
    return {
      document,
      policy: {
        mode: 'manual',
        configured: false,
        problem: `its mode must be one of ${THREAD_MODES.join(', ')}`,
      },
    }
  }
  const organization = threads.organization
  if (mode === 'manual') {
    return {
      document,
      policy: {
        mode: 'manual',
        configured: true,
        ...(typeof organization === 'string' && organization.trim() ? { organization: organization.trim() } : {}),
      },
    }
  }
  if (typeof organization !== 'string' || !organization.trim()) {
    return {
      document,
      policy: {
        mode: 'manual',
        configured: false,
        problem: `mode "${mode}" requires a non-empty organization`,
      },
    }
  }
  return {
    document,
    policy: { mode, organization: organization.trim(), configured: true },
  }
}

export function serializeProjectPolicy(previous, mode, organization) {
  if (!THREAD_MODES.includes(mode)) {
    throw new Error(`Invalid Delta thread mode "${mode}"; must be one of ${THREAD_MODES.join(', ')}`)
  }
  const document = isJsonObject(previous) ? { ...previous } : {}
  const threads = isJsonObject(document.threads) ? { ...document.threads } : {}
  threads.mode = mode
  if (organization === undefined || !String(organization).trim()) {
    delete threads.organization
  } else {
    threads.organization = String(organization).trim()
  }
  document.threads = threads
  return `${JSON.stringify(document, null, 2)}\n`
}

export function recordsAutomatically(policy) {
  return policy.mode === 'private' || policy.mode === 'organization'
}

export async function loadCheckoutPolicy(checkoutRoot) {
  const filePath = policyPath(checkoutRoot)
  try {
    const text = await readFile(filePath, 'utf8')
    return { path: filePath, ...readProjectPolicy(text) }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { path: filePath, ...readProjectPolicy(undefined) }
    }
    throw error
  }
}

export async function excludeFromGit(checkoutRoot, entry = EXCLUDE_ENTRY) {
  try {
    const commonDir = await gitCommonDir(checkoutRoot)
    if (!commonDir) return false
    const excludePath = path.join(commonDir, 'info', 'exclude')
    await mkdir(path.dirname(excludePath), { recursive: true })
    let contents = ''
    try {
      contents = await readFile(excludePath, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const lines = contents.split(/\r?\n/)
    if (lines.some((line) => line.trim() === entry)) return true
    const next = `${contents}${contents && !contents.endsWith('\n') ? '\n' : ''}${entry}\n`
    await writeFile(excludePath, next, 'utf8')
    return true
  } catch {
    return false
  }
}

export async function saveCheckoutPolicy(checkoutRoot, mode, organization) {
  const loaded = await loadCheckoutPolicy(checkoutRoot)
  const serialized = serializeProjectPolicy(loaded.document, mode, organization)
  const target = loaded.path
  await mkdir(path.dirname(target), { recursive: true })
  const tempPath = `${target}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tempPath, serialized, 'utf8')
  await rename(tempPath, target)
  const excluded = await excludeFromGit(checkoutRoot, EXCLUDE_ENTRY)
  return { path: target, excluded, policy: readProjectPolicy(serialized).policy }
}
