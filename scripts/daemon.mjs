#!/usr/bin/env node
/**
 * Fallback background host for Delta mounts & watches.
 *
 * Only spawned when an Antigravity lifecycle hook fires before `mcp-server.mjs`
 * has bound the local IPC endpoint. Automatically shuts down once its owner PID exits.
 */
import { tryStartIpcServer } from '../lib/ipc.mjs'
import { pluginDataDir } from '../lib/paths.mjs'
import { SessionManager } from '../lib/session-manager.mjs'

function parseOwnerPid(argv) {
  const idx = argv.indexOf('--owner-pid')
  if (idx >= 0 && argv[idx + 1]) {
    const parsed = Number(argv[idx + 1])
    if (Number.isSafeInteger(parsed) && parsed > 1) return parsed
  }
  return undefined
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

const dataDir = pluginDataDir()
const ownerPid = parseOwnerPid(process.argv)
const manager = new SessionManager({ dataDir, ownerPid: ownerPid ?? process.pid })

const host = await tryStartIpcServer((method, params) => manager.dispatch(method, params), { dataDir })
if (!host) {
  // Another host (such as mcp-server.mjs) already owns the IPC endpoint.
  process.exit(0)
}

let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  clearInterval(watchdog)
  await host.close().catch(() => {})
  await manager.shutdown().catch(() => {})
  process.exit(0)
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())

const watchdog = setInterval(() => {
  if (ownerPid && !isPidAlive(ownerPid)) {
    void shutdown()
  }
}, 5_000)
watchdog.unref?.()
