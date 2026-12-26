# Changelog

## [0.2.0]

- Added optional `location` field to `delegate` when `target.kind === "spawn"` (`{ kind: "folder", location: { machine, folder } }`, `{ kind: "scratch", machine }`, or `null`), matching `pi__sessions__session__make` while preserving workspace/session default inheritance when omitted.
- Evolved `vikash.kanban.board` to contract version 2 with v1 backwards-compatible `accepts`.
- Fixed A2A inbox ordering when delegating from a board outside the spawned session's ancestor path (so peer agents can still communicate even when Roam's access rules mark the worker Private for holding a direct thing role row).

## [0.1.0]

- Initial release of `vikash.kanban`:
  - Place-scoped `vikash.kanban.board` kind with customizable columns, WIP limits, drag-and-drop cards, priorities, labels, blocked flags, archiving, and comments.
  - Standalone `vikash.kanban.app` in the app switcher to browse and create boards across workspaces.
  - Plain Roam session delegation (assign existing session or spawn a plain new session), live run status lookup, direct follow-up messaging, and structured delegation transcript cards.
  - Code Mode agent tools (`vikash__kanban__board__*`) and composer `@`-mention expansion.
