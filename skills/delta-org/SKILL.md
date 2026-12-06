---
name: delta-org
description: >-
  Manage Delta teams (organizations): list teams, show current team, switch team,
  create a new team, invite teammates by email, or get the dashboard members URL.
  Use when the user invokes /delta-org or asks to manage Delta teams.
---

# Manage Delta Teams (Organizations)

Map the user's request to `delta_org`:

- `/delta-org list` (or no args) -> `delta_org({ action: "list" })`
- `/delta-org current` -> `delta_org({ action: "current" })`
- `/delta-org switch <ID>` -> `delta_org({ action: "switch", organizationId: "<ID>" })`
- `/delta-org create <name>` -> `delta_org({ action: "create", name: "<name>" })`
- `/delta-org invite <email...>` -> `delta_org({ action: "invite", emails: [...] })` (pass `organizationId` if specified)
- `/delta-org manage` -> `delta_org({ action: "manage" })` and present the returned `membersUrl`

Present the result clearly, noting that repositories configured with `/delta-setup` keep the team saved in `.delta/settings.json`.
