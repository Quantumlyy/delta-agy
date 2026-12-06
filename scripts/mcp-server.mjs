#!/usr/bin/env node
/**
 * Antigravity Delta MCP Server (stdio JSON-RPC 2.0, zero external dependencies).
 *
 * Hosts the long-lived `SessionManager` and local IPC server directly inside this
 * Antigravity-managed process so `delta worktree mount` and `delta thread watch`
 * stay alive for the session and shut down cleanly on EOF/SIGTERM.
 * If another live host already owns the IPC socket, proxies requests to it.
 */
import { callIpc, tryStartIpcServer } from '../lib/ipc.mjs'
import { errorText } from '../lib/json.mjs'
import { pluginDataDir, pluginRoot, samePath } from '../lib/paths.mjs'
import { SessionManager } from '../lib/session-manager.mjs'

const SERVER_INFO = {
  name: 'delta-sync',
  version: '0.1.0',
}

const STARTUP_CWD = (() => {
  const cwd = process.cwd()
  return samePath(cwd, pluginRoot()) ? undefined : cwd
})()

const TOOLS = [
  {
    name: 'delta_status',
    description:
      'Inspect Delta sync status for the active Antigravity conversation: CLI path, negotiated contract version, Agent Blame capture support, auth status, .delta/settings.json policy, thread URL, visibility, pending outbox count, watcher state, online participants, and subagent child threads.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Optional Antigravity conversation ID override.' },
        cwd: { type: 'string', description: 'Optional workspace directory override.' },
      },
    },
  },
  {
    name: 'delta_auth',
    description:
      'Check Delta CLI authentication status or start a browser login flow (returns the sign-in URL when startLogin is true).',
    inputSchema: {
      type: 'object',
      properties: {
        startLogin: {
          type: 'boolean',
          description: 'When true and signed out, starts `delta auth login --no-wait` and returns the browser sign-in URL.',
        },
      },
    },
  },
  {
    name: 'delta_setup',
    description:
      'Configure automatic Delta syncing in `.delta/settings.json` at the Git checkout root (and keep it excluded from Git via `$GIT_COMMON_DIR/info/exclude`). Omit `mode` to inspect current policy and list available teams first.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['private', 'organization', 'manual'],
          description: 'Auto-sync mode: "private" (sync all new sessions privately), "organization" (auto-share with team), or "manual".',
        },
        organization: { type: 'string', description: 'Delta organization/team ID to sync to.' },
        createTeam: { type: 'string', description: 'Optional new team name to create before saving policy.' },
        inviteEmails: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional teammate emails to invite when creating a new team.',
        },
        syncCurrent: {
          type: 'boolean',
          description: 'When true, also starts syncing the current session immediately after saving.',
        },
        conversationId: { type: 'string' },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'delta_share',
    description:
      'Export and sync the current Antigravity conversation and its Git checkout to a Delta thread, enabling live recording and Agent Blame. Choose organization visibility, private sync, or invite specific emails.',
    inputSchema: {
      type: 'object',
      properties: {
        audience: {
          type: 'string',
          enum: ['organization', 'private', 'unchanged'],
          description: 'Who can see the thread ("organization", "private", or "unchanged" to reconnect).',
        },
        emails: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional email addresses to invite privately to this thread.',
        },
        conversationId: { type: 'string' },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'delta_unshare',
    description:
      'Make the current Delta thread private while continuing to sync new activity and preserving explicit email invitations.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'delta_pause',
    description:
      'Flush recorded messages and pause Delta syncing for the current conversation (stops the checkout mount and watch; resume anytime with delta_share).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'delta_join',
    description:
      'Join a teammate\'s shared Delta thread by share URL or thread ID. Mounts the thread\'s worktrees and either prepares a clean handoff folder for a fresh session or joins in-place.',
    inputSchema: {
      type: 'object',
      required: ['locator'],
      properties: {
        locator: {
          type: 'string',
          description: 'Delta share URL (https://delta.dev/join/thread_...) or thread ID.',
        },
        inPlace: {
          type: 'boolean',
          description: 'When true, binds this current conversation immediately and returns recent thread history instead of waiting for a new session in the mounted folder.',
        },
        conversationId: { type: 'string' },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'delta_org',
    description: 'Manage Delta organizations (teams): list, current, switch, create, invite, or manage.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'current', 'switch', 'create', 'invite', 'manage'],
        },
        organizationId: { type: 'string', description: 'Organization ID for switch, invite, or manage.' },
        name: { type: 'string', description: 'New organization name for create.' },
        emails: {
          type: 'array',
          items: { type: 'string' },
          description: 'Email addresses for invite.',
        },
      },
    },
  },
  {
    name: 'delta_read_thread',
    description:
      'Read messages from a Delta thread via `delta thread show` (useful for paging older messages omitted from context).',
    inputSchema: {
      type: 'object',
      properties: {
        thread: { type: 'string', description: 'Thread ID or share link (defaults to current session thread).' },
        messages: { type: 'string', description: '1-based message range, e.g. "1-20" or "21-40".' },
        format: { type: 'string', description: 'Output format (default "messages").' },
        conversationId: { type: 'string' },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'delta_resolve_conflict',
    description:
      'Resolve rejected offline changes (`reload_required`) on the current thread by choosing "fork" (Fork & Restore into a kept thread, then discard) or "discard" (discard offline changes).',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['fork', 'discard'] },
        conversationId: { type: 'string' },
        cwd: { type: 'string' },
      },
    },
  },
  {
    name: 'delta_update',
    description: 'Check for or install Delta CLI/App updates.',
    inputSchema: {
      type: 'object',
      properties: {
        checkOnly: { type: 'boolean', description: 'If true, only checks whether an update is available.' },
      },
    },
  },
]

const TOOL_TO_METHOD = {
  delta_status: 'status',
  delta_auth: 'auth',
  delta_setup: 'setup',
  delta_share: 'share',
  delta_unshare: 'unshare',
  delta_pause: 'pause',
  delta_join: 'join',
  delta_org: 'org',
  delta_read_thread: 'readThread',
  delta_resolve_conflict: 'resolveConflict',
  delta_update: 'update',
}

const dataDir = pluginDataDir()
let manager = null
let ipcHost = null

async function initBackend() {
  const localManager = new SessionManager({ dataDir, ownerPid: process.ppid || process.pid })
  const host = await tryStartIpcServer((method, params) => localManager.dispatch(method, params), { dataDir })
  if (host) {
    manager = localManager
    ipcHost = host
  }
}

async function dispatch(method, params) {
  if (manager) return manager.dispatch(method, params)
  return callIpc(method, params, { dataDir, timeoutMs: 120_000 })
}

let useContentLength = false

function sendMessage(message) {
  const json = JSON.stringify(message)
  if (useContentLength) {
    const bytes = Buffer.byteLength(json, 'utf8')
    process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`)
  } else {
    process.stdout.write(`${json}\n`)
  }
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== 'object') return
  const { id, method, params } = msg

  // Notifications have no `id`.
  if (id === undefined) return

  try {
    if (method === 'initialize') {
      const clientVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26'
      sendMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      })
      return
    }

    if (method === 'ping') {
      sendMessage({ jsonrpc: '2.0', id, result: {} })
      return
    }

    if (method === 'tools/list') {
      sendMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
      return
    }

    if (method === 'tools/call') {
      const toolName = params?.name
      const args = params?.arguments ?? {}
      const targetMethod = TOOL_TO_METHOD[toolName]
      if (!targetMethod) {
        sendMessage({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        })
        return
      }
      try {
        const scopedArgs =
          STARTUP_CWD && !args.cwd && !args.conversationId
            ? { ...args, cwd: STARTUP_CWD }
            : args
        const result = await dispatch(targetMethod, scopedArgs)
        sendMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        })
      } catch (error) {
        sendMessage({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: errorText(error) }],
          },
        })
      }
      return
    }

    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  } catch (error) {
    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: errorText(error) },
    })
  }
}

let shutdownPromise = null
function shutdown() {
  if (shutdownPromise) return shutdownPromise
  shutdownPromise = (async () => {
    try {
      if (ipcHost) await ipcHost.close().catch(() => {})
      if (manager) await manager.shutdown().catch(() => {})
    } finally {
      process.exit(0)
    }
  })()
  return shutdownPromise
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())

await initBackend()

let inputBuf = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
  inputBuf = Buffer.concat([inputBuf, chunk])
  drainInput()
})
process.stdin.on('end', () => void shutdown())

function drainInput() {
  while (inputBuf.length > 0) {
    // Support both LSP-style Content-Length framing and standard newline-delimited MCP JSON-RPC.
    const prefix = inputBuf.subarray(0, Math.min(32, inputBuf.length)).toString('utf8')
    if (/^Content-Length:/i.test(prefix)) {
      useContentLength = true
      const headerEnd = inputBuf.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const header = inputBuf.subarray(0, headerEnd).toString('utf8')
      const match = header.match(/Content-Length:\s*(\d+)/i)
      if (!match) {
        inputBuf = inputBuf.subarray(headerEnd + 4)
        continue
      }
      const length = Number(match[1])
      const bodyStart = headerEnd + 4
      if (inputBuf.length < bodyStart + length) return
      const body = inputBuf.subarray(bodyStart, bodyStart + length).toString('utf8')
      inputBuf = inputBuf.subarray(bodyStart + length)
      try {
        void handleRpc(JSON.parse(body))
      } catch {
        // Ignore malformed frame.
      }
      continue
    }

    const nl = inputBuf.indexOf(0x0a)
    if (nl < 0) return
    const line = inputBuf.subarray(0, nl).toString('utf8').trim()
    inputBuf = inputBuf.subarray(nl + 1)
    if (!line) continue
    try {
      void handleRpc(JSON.parse(line))
    } catch {
      // Ignore malformed line.
    }
  }
}
