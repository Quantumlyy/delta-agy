---
name: delta-share
description: >-
  Sync and share the current Antigravity conversation, Git checkout, and Agent Blame
  data to a Delta thread. Use when the user invokes /delta-share or asks to share
  this session on Delta.
---

# Share This Conversation on Delta

Export and continuously sync the current Antigravity session to a Delta thread.

## Steps

1. If the user explicitly provided one or more email addresses (e.g., `/delta-share ada@example.com`), confirm and call `delta_share` with `emails: [...]`.
2. Otherwise:
   - Call `delta_status` first to check sign-in status, repository team, and whether this session is already syncing.
   - If signed out, call `delta_auth` with `startLogin: true` and present the sign-in link before proceeding.
   - Before uploading for the first time, inform the user that Delta uploads this conversation (messages, thinking, tool calls) and the Git checkout's non-ignored files (including uncommitted changes), and ask who should see it:
     - **Share with team** (`audience: "organization"`)
     - **Just me / sync privately** (`audience: "private"`)
     - **Invite specific people by email** (`emails: [...]`)
     - *(If already syncing or paused, also offer **Keep current sharing / reconnect** with `audience: "unchanged"`.)*
3. Call `delta_share` with the chosen audience or email list.
4. Present the resulting **Delta thread URL**, visibility, Agent Blame capture status, and invite summary (if any).
