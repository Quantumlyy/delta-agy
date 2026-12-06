/**
 * Reads Antigravity's `transcript_full.jsonl` (falling back to `transcript.jsonl`)
 * and translates conversation steps, tool calls, plans, and thoughts into Delta's
 * ACP v2 session update records.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { isJsonObject, jsonText, singleLine } from './json.mjs'
import { relativePath } from './paths.mjs'

const LIVE_ACTIVITY_ORIGIN = Object.freeze({
  work_origin: 'external_agent',
  interaction_surface: 'cli',
})

export const MAX_EXPORT_STEPS = 4096

/**
 * Prefer `transcript_full.jsonl` beside `transcript.jsonl` because `transcript.jsonl`
 * truncates large fields and JSON-escapes tool argument strings.
 */
export function resolveFullTranscriptPath(transcriptPath) {
  if (!transcriptPath) return undefined
  const dir = path.dirname(transcriptPath)
  const base = path.basename(transcriptPath)
  if (base === 'transcript.jsonl') return path.join(dir, 'transcript_full.jsonl')
  return transcriptPath
}

export async function readTranscriptSteps(transcriptPath) {
  if (!transcriptPath) return []
  const candidates = [resolveFullTranscriptPath(transcriptPath), transcriptPath]
  const seen = new Set()
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    try {
      const raw = await readFile(candidate, 'utf8')
      const steps = []
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed)
          if (isJsonObject(parsed)) steps.push(parsed)
        } catch {
          // Ignore an incomplete trailing line while Antigravity is mid-write.
        }
      }
      return steps
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
  }
  return []
}

/**
 * Extract the human-authored request from Antigravity's `USER_INPUT` step content,
 * stripping `<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`, and injected `[Delta]` framing.
 */
export function extractUserPromptText(content) {
  if (typeof content !== 'string') return undefined
  const raw = content.trim()
  if (!raw) return undefined
  if (/^\s*\[Delta\](?:\s|$)/.test(raw)) return undefined

  const requestMatches = [...raw.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g)]
  if (requestMatches.length) {
    const joined = requestMatches
      .map((m) => m[1].trim())
      .filter((part) => part && !/^\s*\[Delta\](?:\s|$)/.test(part))
      .join('\n\n')
    return joined || undefined
  }

  const stripped = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .trim()
  if (!stripped || /^\s*\[Delta\](?:\s|$)/.test(stripped)) return undefined
  return stripped
}

/** Strip Antigravity's `Created At:` / `Completed At:` timestamps from tool output text. */
export function cleanToolOutput(content) {
  if (typeof content !== 'string') return content === undefined ? '' : jsonText(content)
  return content.replace(/^Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?/, '').trimEnd()
}

/**
 * Normalize Antigravity tool call args (handling `transcript.jsonl`'s stringified values
 * when `transcript_full.jsonl` is unavailable).
 */
export function normalizeToolArgs(args) {
  if (!isJsonObject(args)) return {}
  const normalized = {}
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string' && value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      try {
        normalized[key] = JSON.parse(value)
        continue
      } catch {
        // Keep raw string if not JSON-encoded.
      }
    }
    normalized[key] = value
  }
  return normalized
}

/** Map Antigravity tool names and arguments to ACP v2 `{ title, kind }`. */
export function toolInfo(name, input, root) {
  const args = normalizeToolArgs(input)
  const str = (key) => (typeof args[key] === 'string' && args[key].trim() ? args[key].trim() : undefined)
  const rel = (key) => {
    const full = str(key)
    return full ? (relativePath(full, root) ?? full) : undefined
  }
  const format = (title, kind) => ({ title: singleLine(title), kind })

  switch (name) {
    case 'run_command':
      return format(str('CommandLine') ?? str('toolSummary') ?? 'Terminal', 'execute')
    case 'read_file':
    case 'view_file': {
      const file = rel('Path') ?? rel('AbsolutePath') ?? 'File'
      const start = typeof args.StartLine === 'number' ? args.StartLine : undefined
      const end = typeof args.EndLine === 'number' ? args.EndLine : undefined
      const range = start && end ? ` (${start}-${end})` : start ? ` (from line ${start})` : ''
      return format(`Read ${file}${range}`, 'read')
    }
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content': {
      const file = rel('Path') ?? rel('TargetFile')
      return format(file ? `Edit ${file}` : 'Edit', 'edit')
    }
    case 'write_file':
    case 'write_to_file': {
      const file = rel('Path') ?? rel('TargetFile')
      return format(file ? `Write ${file}` : 'Write', 'edit')
    }
    case 'search_web':
      return format(str('query') ? `"${str('query')}"` : 'Web search', 'fetch')
    case 'invoke_subagent':
      return format(str('Role') ? `Subagent: ${str('Role')}` : 'Subagent', 'think')
    case 'send_message':
      return format(`Message ${str('Recipient') ?? 'agent'}`, 'other')
    case 'manage_task':
      return format(`Task: ${str('Action') ?? 'manage'}`, 'execute')
    case 'update_steps':
      return format('Update plan', 'think')
    case 'ask_question':
      return format('Ask user', 'other')
    case 'call_mcp_tool': {
      const server = str('ServerName')
      const tool = str('ToolName')
      return format(server && tool ? `${server}:${tool}` : tool ?? 'MCP tool', 'other')
    }
    default:
      return format(name || 'Tool', 'other')
  }
}

/**
 * Convert Antigravity's `update_steps` checklist into an ACP v2 `plan_update`
 * (accepted on recording contract >= 10).
 */
export function planUpdateFromArgs(input) {
  const args = normalizeToolArgs(input)
  if (!Array.isArray(args.steps)) return undefined
  const statusMap = {
    pending: 'pending',
    in_progress: 'in_progress',
    done: 'completed',
    completed: 'completed',
    skipped: 'completed',
    failed: 'pending',
  }
  const entries = args.steps.flatMap((step) => {
    if (!isJsonObject(step) || typeof step.title !== 'string' || !step.title.trim()) return []
    const status = statusMap[step.status]
    if (!status) return []
    return [{ content: step.title.trim(), priority: 'medium', status }]
  })
  if (!entries.length) return undefined
  return { sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'plan', entries } }
}

/** Whether a tool call should be omitted from Delta's transcript (e.g., plugin's own internal Delta calls). */
export function isOmittedTool(name, args, plansEnabled = false) {
  if (typeof name !== 'string') return false
  if (plansEnabled && name === 'update_steps') return true
  if (name === 'mcp_delta_sync_delta_status' || name === 'mcp_delta_sync_delta_share') return false
  if (name === 'call_mcp_tool') {
    const normalized = normalizeToolArgs(args)
    if (normalized.ServerName === 'delta_sync') return false
  }
  return false
}

/** Attach live activity telemetry metadata (only for live records, never historical snapshots). */
export function withLiveActivity(update) {
  let activityKind
  if (
    update.sessionUpdate === 'user_message' ||
    update.sessionUpdate === 'agent_message' ||
    update.sessionUpdate === 'agent_thought'
  ) {
    activityKind = update.sessionUpdate
  } else if (update.sessionUpdate === 'tool_call_update') {
    const hasDiff = Array.isArray(update.content) && update.content.some((c) => isJsonObject(c) && c.type === 'diff')
    activityKind = hasDiff ? 'edit' : 'tool_call'
  }
  if (!activityKind) return update
  const meta = isJsonObject(update._meta) ? update._meta : {}
  const delta = isJsonObject(meta.delta) ? meta.delta : {}
  return {
    ...update,
    _meta: { ...meta, delta: { ...delta, ...LIVE_ACTIVITY_ORIGIN, activity_kind: activityKind } },
  }
}

export function buildToolStartUpdate({ toolCallId, name, args, root }) {
  const normalized = normalizeToolArgs(args)
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    name: name || 'Tool',
    ...toolInfo(name, normalized, root),
    status: 'in_progress',
    rawInput: normalized,
  }
}

export function buildToolFinishUpdate({ toolCallId, error, output, diffBlocks = [] }) {
  const failed = Boolean(error)
  const content = []
  if (output !== undefined && output !== null && !diffBlocks.length) {
    const text = typeof output === 'string' ? output : jsonText(output)
    if (text) content.push({ type: 'content', content: { type: 'text', text } })
  }
  if (diffBlocks.length) content.push(...diffBlocks)
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: failed ? 'failed' : 'completed',
    rawOutput: diffBlocks.length ? null : failed ? error : output ?? '',
    ...(content.length ? { content } : {}),
  }
}

/**
 * Parse a `PLANNER_RESPONSE` step into zero or more ACP v2 updates (thought + text reply).
 * Tool calls are emitted separately during live hooks (with exact `toolCall.id`),
 * or paired during historical snapshot export below.
 */
export function plannerMessageUpdates(step) {
  const updates = []
  const idx = step.step_index ?? 0
  if (typeof step.thinking === 'string' && step.thinking.trim()) {
    updates.push({
      sessionUpdate: 'agent_thought',
      messageId: `step:${idx}:thought`,
      content: [{ type: 'text', text: step.thinking.trim() }],
    })
  }
  const replyText =
    typeof step.content === 'string'
      ? step.content
      : typeof step.response === 'string'
        ? step.response
        : typeof step.text === 'string'
          ? step.text
          : ''
  if (replyText.trim()) {
    updates.push({
      sessionUpdate: 'agent_message',
      messageId: `step:${idx}:message`,
      content: [{ type: 'text', text: replyText }],
    })
  }
  return updates
}

/**
 * Convert a slice of Antigravity transcript steps into ACP v2 updates for historical export
 * (used on `/delta-share` or resuming after `/delta-pause`).
 */
export function exportTranscriptUpdates(steps, { root, idPrefix = 'snapshot', plans = false } = {}) {
  const bounded = steps.slice(-MAX_EXPORT_STEPS)
  const updates = []
  const pendingCalls = []

  for (const step of bounded) {
    const idx = step.step_index ?? 0

    if (step.type === 'USER_INPUT' && step.source === 'USER_EXPLICIT') {
      const text = extractUserPromptText(step.content)
      if (text) {
        updates.push({
          sessionUpdate: 'user_message',
          messageId: `${idPrefix}:step:${idx}:user`,
          content: [{ type: 'text', text }],
        })
      }
      continue
    }

    if (step.type === 'PLANNER_RESPONSE') {
      if (typeof step.thinking === 'string' && step.thinking.trim()) {
        updates.push({
          sessionUpdate: 'agent_thought',
          messageId: `${idPrefix}:step:${idx}:thought`,
          content: [{ type: 'text', text: step.thinking.trim() }],
        })
      }
      if (Array.isArray(step.tool_calls)) {
        for (const [callIdx, call] of step.tool_calls.entries()) {
          if (!isJsonObject(call)) continue
          const name = typeof call.name === 'string' ? call.name : 'Tool'
          const args = normalizeToolArgs(call.args)
          if (plans && name === 'update_steps') {
            const plan = planUpdateFromArgs(args)
            if (plan) updates.push(plan)
            pendingCalls.push({ omitted: true })
            continue
          }
          const toolCallId = typeof call.id === 'string' && call.id ? call.id : `${idPrefix}:step:${idx}:call:${callIdx}`
          updates.push(buildToolStartUpdate({ toolCallId, name, args, root }))
          pendingCalls.push({ toolCallId, name, omitted: false })
        }
      }
      const replyText =
        typeof step.content === 'string'
          ? step.content
          : typeof step.response === 'string'
            ? step.response
            : typeof step.text === 'string'
              ? step.text
              : ''
      if (replyText.trim()) {
        updates.push({
          sessionUpdate: 'agent_message',
          messageId: `${idPrefix}:step:${idx}:message`,
          content: [{ type: 'text', text: replyText }],
        })
      }
      continue
    }

    if (step.type === 'GENERIC' && step.source === 'MODEL' && pendingCalls.length > 0) {
      const matched = pendingCalls.shift()
      if (!matched || matched.omitted) continue
      const output = cleanToolOutput(step.content)
      const failed = step.status === 'ERROR' || Boolean(step.error)
      updates.push(
        buildToolFinishUpdate({
          toolCallId: matched.toolCallId,
          error: failed ? step.error || output || 'Tool failed.' : undefined,
          output,
        }),
      )
    }
  }

  return updates
}

/** Map Antigravity's Stop hook `terminationReason` to Delta's ACP `stopReason`. */
export function mapStopReason(terminationReason) {
  switch (terminationReason) {
    case 'NO_TOOL_CALL':
    case 'TERMINAL_STEP_TYPE':
    case 'INJECTED_RESPONSE':
    case 'MAX_INVOCATIONS':
    case 'MAX_FORCED_INVOCATIONS':
    case 'MAX_TOKEN_BUDGET_EXCEEDED':
      return 'end_turn'
    case 'USER_CANCELED':
    case 'TERMINAL_CUSTOM_HOOK':
      return 'cancelled'
    case 'ERROR':
      return 'error'
    default:
      return 'end_turn'
  }
}

/**
 * Extract child conversation IDs from an `invoke_subagent` tool result text so child
 * conversations can be linked to their parent Delta thread.
 */
export function extractSubagentConversationId(outputText) {
  if (typeof outputText !== 'string') return undefined
  const jsonMatch = outputText.match(/"conversationId"\s*:\s*"([0-9a-f-]{8,64})"/i)
  if (jsonMatch) return jsonMatch[1]
  const labelMatch = outputText.match(/conversation(?:\s+id|_id|Id)[:=\s]+([0-9a-f-]{8,64})/i)
  return labelMatch?.[1]
}
