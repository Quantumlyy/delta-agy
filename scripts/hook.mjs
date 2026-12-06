#!/usr/bin/env node
/**
 * Antigravity lifecycle hook entrypoint (`hooks.json`).
 *
 * Reads the hook payload JSON from stdin, correlates active conversation context for
 * MCP tools, forwards active Delta sessions to the long-lived host over local IPC,
 * and always fails open (exit 0 + valid JSON on stdout) so Delta never breaks Antigravity.
 */
import { callOrStartHost } from '../lib/ipc.mjs'
import { gitCheckoutRoot, pluginDataDir } from '../lib/paths.mjs'
import { loadCheckoutPolicy, recordsAutomatically } from '../lib/project-policy.mjs'
import { StateStore } from '../lib/state.mjs'

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function defaultOutput(hookEventName) {
  return hookEventName === 'PreToolUse' ? { decision: 'allow' } : {}
}

/**
 * Avoid spawning a fallback daemon in workspaces that have no Delta binding,
 * no `.delta/settings.json` auto-sync policy, no pending join handoff, and no subagent link.
 */
async function needsDeltaHost(store, payload) {
  const sessionId = payload.conversationId
  if (!sessionId) return false
  if (await store.hasBinding(sessionId)) return true
  if (await store.getSubagentLink(sessionId)) return true

  const cwd = payload.cwd || payload.workspacePaths?.[0]
  if (cwd) {
    const handoff = await store.findHandoffForDirectory(cwd).catch(() => undefined)
    if (handoff) return true

    if (payload.hookEventName === 'SessionStart' || payload.hookEventName === 'PreInvocation') {
      try {
        const root = await gitCheckoutRoot(cwd)
        const { policy } = await loadCheckoutPolicy(root)
        if (recordsAutomatically(policy) || policy.problem) return true
      } catch {
        // Not a Git checkout or no policy.
      }
    }
  }
  return false
}

async function main() {
  let payload
  try {
    const raw = await readStdin()
    if (!raw.trim()) {
      process.stdout.write('{}\n')
      return
    }
    payload = JSON.parse(raw)
  } catch {
    process.stdout.write('{}\n')
    return
  }

  const hookEventName = payload?.hookEventName
  const fallback = defaultOutput(hookEventName)

  try {
    const dataDir = pluginDataDir()
    const store = new StateStore(dataDir)
    await store.recordActiveContext(payload).catch(() => {})

    if (!(await needsDeltaHost(store, payload))) {
      process.stdout.write(`${JSON.stringify(fallback)}\n`)
      return
    }

    const response = await callOrStartHost('hook', payload, {
      dataDir,
      timeoutMs: hookEventName === 'Stop' ? 12_000 : 8_000,
    })
    process.stdout.write(`${JSON.stringify(response ?? fallback)}\n`)
  } catch {
    // Fail open cleanly per Antigravity's hook contract.
    process.stdout.write(`${JSON.stringify(fallback)}\n`)
  }
}

await main()
