---
name: delta-status
description: >-
  Show Delta sync status, thread URL, Agent Blame capture availability, contract
  version, online participants, child subagent threads, pending outbox records,
  and any offline sync conflicts. Use when the user invokes /delta-status.
---

# Delta Sync & Agent Blame Status

1. Call `delta_status` with the current `conversationId` and workspace `cwd`.
2. Report:
   - Delta CLI path, negotiated contract version, and `agentBlame` status (`supported`, `active`, `attempted`, `succeeded`, `failed`, and any `lastError` or `disabledReason`).
   - Sign-in status and `.delta/settings.json` repository policy.
   - Thread ID, share URL, visibility, upload state, mounted checkout paths, and watcher phase.
   - Pending vs acknowledged outbox records, online participants, and recorded subagent child threads.
   - If `refusedOffline` is `true`, explain that offline changes conflicted with the server and offer **Fork & Restore** (`delta_resolve_conflict({ action: "fork" })`) or **Discard** (`delta_resolve_conflict({ action: "discard" })`).
