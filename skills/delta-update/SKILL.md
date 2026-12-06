---
name: delta-update
description: >-
  Check for or install updates to the Delta CLI and app. Use when the user invokes
  /delta-update or asks to update Delta.
---

# Update Delta CLI

1. If the user asked only to check, call `delta_update({ checkOnly: true })`.
2. Otherwise call `delta_update({ checkOnly: false })` (or check first and confirm if desired).
3. Report the installed version, latest version, and whether a restart or manual step is required.
