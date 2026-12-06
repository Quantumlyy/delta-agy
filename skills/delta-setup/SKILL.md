---
name: delta-setup
description: >-
  Configure automatic Delta syncing and Agent Blame for the current Git repository
  in .delta/settings.json. Use when the user invokes /delta-setup or asks to set up
  Delta for this repo.
---

# Set Up Delta for This Repository

Guide the user through configuring `.delta/settings.json` (shared across Delta App, Claude Code, and Antigravity) while keeping it excluded from Git via `$GIT_COMMON_DIR/info/exclude`.

## Steps

1. Call `delta_setup` with **no `mode`** first to verify the Git checkout, Git remote, Delta CLI contract, sign-in status, existing policy, and available teams.
   - If the Delta CLI is missing, tell the user to install Delta from `https://delta.dev` (or set `DELTA_CLI_PATH`) and retry.
   - If signed out, call `delta_auth` with `startLogin: true`, show the sign-in URL, and wait for the user to finish signing in in their browser.
2. Ask the user to choose:
   - **Team / Organization**: Pick from the returned `organizations` list (or offer to create a new team with `createTeam` and optional `inviteEmails`).
   - **Sync Mode**:
     - `private`: Every new session syncs automatically; only you can see it until you share it.
     - `organization`: Every new session syncs and is shared with the selected team (not available for personal organizations).
     - `manual`: Sync only when you explicitly run `/delta-share`.
   - Clearly explain before saving that Delta stores the conversation and a copy of the checkout's non-ignored files (including uncommitted changes).
3. Ask whether they also want to sync the **current** session immediately (`syncCurrent: true`).
4. Call `delta_setup` with the user's chosen `mode`, `organization` (or `createTeam`/`inviteEmails`), and `syncCurrent`, then report the saved `.delta/settings.json` path and share link (if synced).
