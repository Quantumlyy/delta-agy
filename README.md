# Delta for Antigravity

[Delta](https://delta.dev) gives every coding agent session a shareable URL, synchronized Git checkouts, and **Agent Blame** — attributing file edits directly back to the exact agent tool call, turn, and prompt that produced them.

This native [Google Antigravity](https://antigravity.google/docs/plugins/) plugin brings full Delta CLI support (contract versions `8`–`13`) to Antigravity CLI, Antigravity App, and Antigravity IDE, with zero external npm dependencies.

## Features

- **Agent Blame (`thread capture`, contract >= 11)**: Automatically brackets file-editing tools (`edit_file`, `write_file`, `run_command`) with `delta thread capture start` / `stop` timestamps and attaches unified `git_patch` diffs on file edits. Any capture refusal from the CLI is surfaced directly in `delta_status.agentBlame` (current Delta CLI builds allowlist `claude-code` and `pi` for `thread capture`; once Delta opens `thread capture` to custom `--source` plugins, Agent Blame attribution activates automatically).
- **Automatic & Manual Syncing**: Shares the exact `.delta/settings.json` repository policy format with Delta App and Delta's Claude Code plugin (`manual`, `private`, or `organization`), kept out of Git via `$GIT_COMMON_DIR/info/exclude`.
- **Multiplayer Collaboration**: Streams teammate messages, agent replies, and inline Delta review `<comments>` into Antigravity before each turn (`PreInvocation`) via `delta thread watch --participate Antigravity`, and immediately stops local turns superseded by a teammate (`PreToolUse` / `PreInvocation` / `PostInvocation`).
- **Join Teammates' Threads**: Mounts a shared thread's synced worktrees via `delta thread mount --owner` with seamless handoff to a fresh Antigravity session (or in-place joining).
- **Subagent Child Threads**: Links spawned Antigravity subagents (`invoke_subagent`) to child threads under the parent Delta thread with sender attribution.
- **Durable Offline Outbox & Conflict Recovery**: Writes atomic per-sequence JSONL records before sending, handles partial batch acknowledgments, retries transient failures with backoff, and supports `Fork & Restore` / `Discard` on offline `reload_required` conflicts.
- **Plan Syncing (contract >= 10)**: Translates Antigravity `update_steps` checklists into ACP v2 `plan_update` records.

## Prerequisites

- **Node.js 20+**
- **Delta CLI** (`0.22.0` or newer, contract `>= 8`; contract `>= 11` for Agent Blame) installed from [delta.dev](https://delta.dev).
  - Discovery automatically probes `PATH` with `delta --json thread contract` so `git-delta` is never confused with Zed's Delta CLI, and also checks standard macOS/Linux/Windows Delta install locations or `DELTA_CLI_PATH`.
- A Git repository with a remote (`origin` if multiple remotes exist) for sharing/syncing.

## Installation

### From a local checkout

```bash
agy plugin validate --strict .
agy plugin install .
agy plugin list
```

### From GitHub

```bash
agy plugin install https://github.com/Quantumlyy/delta-agy
```

### Workspace-local installation

Copy or symlink this directory into `.agents/plugins/delta` at your project root.

## Commands (Skills)

| Command | Description |
| --- | --- |
| `/delta` | Show Delta status and interactive command menu (also accepts `/delta share`, `/delta join <link>`, etc.) |
| `/delta-setup` | Configure this repository's team and automatic sync mode in `.delta/settings.json` |
| `/delta-share [email...]` | Export and sync this session (to team, privately, or invited emails) |
| `/delta-unshare` | Make the current thread private while continuing to sync |
| `/delta-pause` | Flush pending records and pause Delta syncing for this session |
| `/delta-join <link>` | Mount and join a teammate's shared Delta thread |
| `/delta-status` | Inspect CLI, contract version, Agent Blame status, outbox queue, presence, and child threads |
| `/delta-org <action>` | Manage Delta teams (`list`, `current`, `switch`, `create`, `invite`, `manage`) |
| `/delta-update` | Check for or install Delta CLI updates |

## Architecture

Antigravity runs lifecycle hooks (`hooks.json`) as short-lived commands while managing a plugin's stdio MCP server (`mcp_config.json`) for the lifetime of the session.

- **`scripts/mcp-server.mjs`** hosts both the MCP tools (`delta_*`) and the long-lived `SessionManager` + per-user local IPC server, keeping `delta worktree mount`, `delta thread mount`, and `delta thread watch` alive for the session and shutting them down cleanly on exit.
- **`scripts/hook.mjs`** handles `SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, and `Stop`, forwarding active sessions over local IPC (with a fast-path no-op in unconfigured repos and an automatic `scripts/daemon.mjs` fallback if a hook fires before MCP starts).
- **`lib/`** holds pure zero-dependency ESM modules for the Delta CLI contract, `.delta/settings.json` policy, durable outbox, Antigravity `transcript_full.jsonl` translation, unified diffing, Agent Blame capture, and remote watch state/ledger.

## Privacy

Nothing is uploaded until you run `/delta-share`, join a thread with `/delta-join`, or configure automatic syncing (`private` or `organization`) in `.delta/settings.json`. Synced sessions record conversation prompts, responses, thinking, tool calls, and non-ignored checkout files (including uncommitted changes).

## Development & Testing

```bash
npm test
agy plugin validate --strict .
```

## License

MIT — see [LICENSE](LICENSE).
