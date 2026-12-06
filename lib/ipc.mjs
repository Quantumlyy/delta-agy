/**
 * Lightweight newline-delimited JSON-RPC over a per-user local IPC socket
 * (Unix domain socket on macOS/Linux, named pipe on Windows).
 *
 * Hosted directly inside `scripts/mcp-server.mjs` during normal sessions, with
 * an automatic detached `scripts/daemon.mjs` fallback if a hook fires before MCP starts.
 */
import { spawn } from 'node:child_process'
import { unlink } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { errorText } from './json.mjs'
import { ipcEndpoint, pluginDataDir, pluginRoot } from './paths.mjs'

export async function callIpc(method, params = {}, options = {}) {
  const endpoint = options.endpoint ?? ipcEndpoint(options.dataDir ?? pluginDataDir())
  const timeoutMs = options.timeoutMs ?? 12_000

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint)
    let buffer = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error(`Delta IPC timed out (${method})`))
    }, timeoutMs)

    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.end()
      fn(value)
    }

    socket.on('connect', () => {
      const payload = `${JSON.stringify({ id: 1, method, params })}\n`
      socket.write(payload, 'utf8')
    })

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const idx = buffer.indexOf('\n')
      if (idx < 0) return
      const line = buffer.slice(0, idx).trim()
      if (!line) return
      try {
        const msg = JSON.parse(line)
        if (msg.error) {
          const err = new Error(msg.error.message || 'Delta IPC error')
          if (msg.error.code) err.code = msg.error.code
          finish(reject, err)
        } else {
          finish(resolve, msg.result)
        }
      } catch (error) {
        finish(reject, error)
      }
    })

    socket.on('error', (error) => {
      finish(reject, error)
    })

    socket.on('end', () => {
      if (!settled) {
        finish(reject, new Error(`Delta IPC connection closed before response (${method})`))
      }
    })
  })
}

async function isIpcAlive(endpoint) {
  try {
    const res = await callIpc('ping', {}, { endpoint, timeoutMs: 800 })
    return Boolean(res?.ok)
  } catch {
    return false
  }
}

/**
 * Try to bind the local IPC server. Returns `{ server, close }` if this process
 * won ownership of the endpoint, or `undefined` if another live host already owns it.
 */
export async function tryStartIpcServer(handler, options = {}) {
  const endpoint = options.endpoint ?? ipcEndpoint(options.dataDir ?? pluginDataDir())
  if (await isIpcAlive(endpoint)) return undefined

  if (process.platform !== 'win32') {
    await unlink(endpoint).catch(() => {})
  }

  const server = net.createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let idx
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        void handleLine(socket, line, handler)
      }
    })
    socket.on('error', () => {
      // Client disconnected abruptly; ignore.
    })
  })

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(endpoint, () => {
        server.off('error', reject)
        resolve()
      })
    })
  } catch (error) {
    if (error?.code === 'EADDRINUSE' && (await isIpcAlive(endpoint))) {
      return undefined
    }
    throw error
  }

  const close = async () => {
    await new Promise((resolve) => server.close(() => resolve()))
    if (process.platform !== 'win32') {
      await unlink(endpoint).catch(() => {})
    }
  }

  return { server, endpoint, close }
}

async function handleLine(socket, line, handler) {
  let req
  try {
    req = JSON.parse(line)
  } catch {
    writeResponse(socket, { id: null, error: { message: 'Invalid JSON request' } })
    return
  }
  const id = req?.id ?? null
  try {
    if (req?.method === 'ping') {
      writeResponse(socket, { id, result: { ok: true, pid: process.pid } })
      return
    }
    const result = await handler(req.method, req.params ?? {})
    writeResponse(socket, { id, result })
  } catch (error) {
    writeResponse(socket, {
      id,
      error: {
        message: errorText(error),
        ...(error?.code ? { code: error.code } : {}),
      },
    })
  }
}

function writeResponse(socket, payload) {
  if (socket.destroyed || !socket.writable) return
  try {
    socket.write(`${JSON.stringify(payload)}\n`, 'utf8')
  } catch {
    // Ignore closed socket writes.
  }
}

/**
 * Call the active IPC host, spawning the fallback `scripts/daemon.mjs` only if
 * no MCP server or daemon is listening yet.
 */
export async function callOrStartHost(method, params = {}, options = {}) {
  const dataDir = options.dataDir ?? pluginDataDir()
  const endpoint = options.endpoint ?? ipcEndpoint(dataDir)

  try {
    return await callIpc(method, params, { endpoint, timeoutMs: options.timeoutMs })
  } catch (error) {
    const missing = ['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'].includes(error?.code)
    if (!missing || options.spawnFallback === false) throw error
  }

  const daemonScript = path.join(pluginRoot(), 'scripts', 'daemon.mjs')
  const ownerPid = options.ownerPid ?? process.ppid
  const child = spawn(process.execPath, [daemonScript, '--owner-pid', String(ownerPid)], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, PLUGIN_DATA: dataDir },
    windowsHide: true,
  })
  child.unref()

  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 60))
    if (await isIpcAlive(endpoint)) {
      return callIpc(method, params, { endpoint, timeoutMs: options.timeoutMs })
    }
  }
  throw new Error('Delta background host failed to start in time')
}
