---
name: delta
description: >-
  Open the Delta command menu or run any Delta subcommand (share, join, setup,
  unshare, pause, status, org, update, or conflict resolution). Use when the user
  invokes /delta or asks to manage Delta threads and Agent Blame in Antigravity.
---

# Delta Command Hub

Handle `/delta` and `/delta <subcommand>` requests using the `delta_sync` MCP tools.

## Dispatch Rules

- If the user passed a subcommand after `/delta`:
  - `share [emails...]` -> follow the `delta-share` workflow using `delta_share`.
  - `unshare` -> call `delta_unshare`.
  - `pause` -> call `delta_pause`.
  - `join <link>` -> call `delta_join` with `locator: "<link>"`.
  - `setup` -> follow the `delta-setup` workflow using `delta_setup`.
  - `status` -> call `delta_status`.
  - `org <list|current|switch|create|invite|manage> ...` -> call `delta_org`.
  - `update` -> call `delta_update`.
  - `resolve fork` / `resolve discard` -> call `delta_resolve_conflict`.
- If the user invoked bare `/delta` with no subcommand:
  1. Call `delta_status` first to check current CLI, auth, repository policy, and session sync state.
  2. Summarize the session's Delta state (thread URL, visibility, Agent Blame capture status, pending records, or offline conflict if any).
  3. Offer the relevant next actions (Share session, Join a shared thread, Set up automatic syncing, Pause syncing, Make private, Manage teams, Resolve offline conflict, or Check for Delta updates).
