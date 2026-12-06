---
name: delta-unshare
description: >-
  Make the current shared Delta thread private while continuing to sync new
  activity and preserving explicit email invitations. Use when the user invokes
  /delta-unshare or asks to make this Delta thread private.
---

# Make Current Delta Thread Private

1. Call `delta_unshare` for the active conversation.
2. Confirm that visibility is now `private`, note that live syncing and Agent Blame continue, and remind the user that people invited explicitly by email retain access.
