---
name: delta-pause
description: >-
  Flush pending records and pause Delta syncing for the current Antigravity
  conversation without modifying thread visibility. Use when the user invokes
  /delta-pause or asks to stop syncing this session.
---

# Pause Delta Syncing

1. Call `delta_pause` for the active conversation.
2. Report whether syncing was paused, how many unsent records (if any) remain queued locally, and remind the user that running `/delta-share` resumes syncing into the same thread.
3. Note that a joined thread session cannot be paused because it works directly in the thread's mounted checkout.
