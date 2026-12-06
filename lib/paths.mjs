/**
 * Cross-platform path helpers for macOS, Linux, and Windows.
 *
 * Mirrors Delta's path semantics:
 * - Strips Windows `\\?\` and `\\?\UNC\` canonical prefixes emitted by Delta (Rust)
 *   and normalizes Windows separators without mutating Unix case sensitivity.
 * - Uses owner-private runtime directories (`XDG_RUNTIME_DIR` on Linux, private
 *   `os.tmpdir()` subdir on macOS keeping `sun_path` well under 104 bytes, named
 *   pipes on Windows) for daemon IPC.
 */
import { execFile } from 'node:child_process'
import { mkdirSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { sha256Hex } from './json.mjs'

const execFileAsync = promisify(execFile)
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))

export function pluginRoot() {
  return process.env.PLUGIN_ROOT ? path.resolve(process.env.PLUGIN_ROOT) : path.resolve(MODULE_DIR, '..')
}

export function pluginDataDir() {
  if (process.env.DELTA_AGY_DATA_DIR) return path.resolve(process.env.DELTA_AGY_DATA_DIR)
  if (process.env.PLUGIN_DATA) return path.resolve(process.env.PLUGIN_DATA)
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'delta')
}

function isWindowsPath(value) {
  return typeof value === 'string' && (/^[a-z]:[\\/]/i.test(value) || value.startsWith('\\\\'))
}

/**
 * Pure path key matching Delta's cross-platform comparison:
 * - On Windows paths (or when paired with a Windows counterpart), converts `\` -> `/`
 *   and strips `\\?\` and `\\?\UNC\` extended-length prefixes, normalizing drive letter case.
 * - On POSIX (macOS and Linux), preserves exact spelling and case, trimming trailing slashes.
 */
export function pathKey(target, ...counterparts) {
  if (!target || typeof target !== 'string') return ''
  const win = isWindowsPath(target) || counterparts.some(isWindowsPath)
  if (!win) {
    const trimmed = target.replace(/\/+$/, '')
    return trimmed || '/'
  }
  const stripped = target
    .replace(/\\/g, '/')
    .replace(/^\/\/\?\/UNC\//i, '//')
    .replace(/^\/\/\?\//, '')
    .replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`)
  if (/^[A-Z]:\/?$/.test(stripped)) return `${stripped[0]}:/`
  return stripped.replace(/\/+$/, '')
}

export function isAbsolutePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return false
  if (value.startsWith('/')) return true
  const key = pathKey(value)
  return /^[A-Z]:\//.test(key) || /^\/\/[^/]+\/[^/]+(?:\/|$)/.test(key)
}

/** Resolve symlinks (e.g., macOS `/var` -> `/private/var`) when the path exists on disk. */
export function canonicalPath(target) {
  if (!target || typeof target !== 'string') return ''
  const resolved = path.resolve(target)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

export function samePath(left, right) {
  if (!left || !right) return false
  if (pathKey(left, right) === pathKey(right, left)) return true
  // On macOS/Linux, a workspace path like `/var/...` and Delta's `/private/var/...` refer to the same inode.
  const cLeft = canonicalPath(left)
  const cRight = canonicalPath(right)
  return pathKey(cLeft, cRight) === pathKey(cRight, cLeft)
}

export function isWithin(child, parent) {
  if (!child || !parent) return false
  const inner = pathKey(child, parent)
  const outer = pathKey(parent, child).replace(/\/+$/, '')
  if (inner === outer || inner.startsWith(`${outer}/`)) return true
  const cInner = pathKey(canonicalPath(child), canonicalPath(parent))
  const cOuter = pathKey(canonicalPath(parent), canonicalPath(child)).replace(/\/+$/, '')
  return cInner === cOuter || cInner.startsWith(`${cOuter}/`)
}

/** Relative POSIX path from `root` to `filePath`, or `undefined` if outside `root`. */
export function relativePath(filePath, root) {
  if (!filePath || !root) return undefined
  if (!isWithin(filePath, root) || samePath(filePath, root)) return undefined
  const cFile = pathKey(canonicalPath(filePath), canonicalPath(root))
  const cRoot = pathKey(canonicalPath(root), canonicalPath(filePath)).replace(/\/+$/, '')
  if (!cFile.startsWith(`${cRoot}/`)) return undefined
  return cFile.slice(cRoot.length + 1)
}

/**
 * Invertible, collision-free filename encoding matching delta-claude's `fileNameOf`.
 * Letters, digits, `_`, and `-` remain untouched; any other code unit becomes `%xxxx`.
 */
export function safeFileName(id) {
  return String(id).replace(/[^A-Za-z0-9_-]/g, (ch) => `%${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * Private per-user IPC endpoint for daemon communication.
 * - Windows: named pipe `\\.\pipe\delta-agy-<hash>`
 * - Linux: `$XDG_RUNTIME_DIR/delta-agy/<hash>.sock` (or `0700` dir under `os.tmpdir()`)
 * - macOS: `0700` short dir under per-user `os.tmpdir()` (keeps `sun_path` well below 104 bytes)
 */
export function ipcEndpoint(dataDir = pluginDataDir()) {
  const hash = sha256Hex(pathKey(canonicalPath(dataDir)), 8)
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\delta-agy-${hash}`
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u'
  const baseDir =
    process.platform === 'linux' && process.env.XDG_RUNTIME_DIR
      ? path.join(process.env.XDG_RUNTIME_DIR, 'delta-agy')
      : path.join(os.tmpdir(), `d-agy-${uid}`)
  try {
    mkdirSync(baseDir, { recursive: true, mode: 0o700 })
  } catch {
    // Caller surfaces error if socket bind fails.
  }
  return path.join(baseDir, `${hash}.sock`)
}

export async function runGit(args, cwd, timeoutMs = 15_000) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    })
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (error) {
    return {
      ok: false,
      stdout: typeof error?.stdout === 'string' ? error.stdout.trim() : '',
      stderr: typeof error?.stderr === 'string' ? error.stderr.trim() : String(error?.message ?? error),
    }
  }
}

export async function gitCheckoutRoot(cwd) {
  if (!cwd) throw new Error('No workspace directory is active; open a Git checkout first')
  const res = await runGit(['rev-parse', '--show-toplevel'], cwd)
  if (!res.ok || !res.stdout) {
    throw new Error('Current directory is not inside a Git checkout; open a Git repository first')
  }
  return canonicalPath(res.stdout)
}

export async function gitCommonDir(cwd) {
  if (!cwd) return undefined
  let res = await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd)
  if (!res.ok || !res.stdout) {
    res = await runGit(['rev-parse', '--git-common-dir'], cwd)
    if (!res.ok || !res.stdout) return undefined
    return canonicalPath(path.resolve(cwd, res.stdout))
  }
  return canonicalPath(res.stdout)
}

export async function gitRemotes(root) {
  const res = await runGit(['remote'], root)
  if (!res.ok) return undefined
  return res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}
