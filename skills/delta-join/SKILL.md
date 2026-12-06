---
name: delta-join
description: >-
  Join a teammate's shared Delta thread by share link or thread ID, mounting its
  synced checkouts and loading conversation history. Use when the user invokes
  /delta-join or asks to join a Delta thread.
---

# Join a Shared Delta Thread

Connect to a teammate's shared Delta thread and mount its synchronized Git checkouts.

## Steps

1. Extract the Delta share URL (e.g., `https://delta.dev/join/thread_...`) or thread ID from the user's message. If missing, ask the user for the thread link.
2. Call `delta_join` with `locator: "<link>"`.
   - If the user explicitly asks to stay in the current conversation instead of opening a fresh session in the mounted checkout, pass `inPlace: true`.
3. Handle the returned status:
   - **`mounted_for_handoff`**: Show the mounted directory and worktree paths, give the exact command (`cd "<directory>" && agy` or opening that folder in Antigravity App/IDE) so the new session claims the thread cleanly, and mention that they can also ask to join in-place if they prefer staying in this conversation.
   - **`joined_in_place`** or **`reconnected`**: Summarize the thread title, URL, mounted worktree paths, and recent conversation history returned by `delta_join`. Remind the user to make all file edits inside the mounted directory and note that sending a prompt takes over any running turn on the thread.
4. Do not run `/delta-share` in a joined session; recover a disconnected joined session by calling `delta_join` again with the same link.
