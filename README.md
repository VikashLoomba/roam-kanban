# Kanban

Kanban boards for Pi Roam so agents can orchestrate, delegate, and report on work across Roam sessions while owners keep a live overview of everything in flight. Intentionally plain and focused: no worktrees, git automation, or opinionated repo workflows.

## Install

Install directly into a running Pi Roam instance from the CLI:

```sh
pi-roam plugin install git:github.com/VikashLoomba/roam-kanban
```

Or add `git:github.com/VikashLoomba/roam-kanban` from the **Plugins** page in Pi Roam.

## What it adds

- **Kanban board kind (`vikash.kanban.board`)**: a place-scoped content thing usable in Global, any Project/Workspace, or inside a Session. Openable beside chat, shareable via Roam roles, and `@`-mentionable in composers (expands to a compact column-by-column snapshot with card IDs, priorities, blockers, and assigned sessions).
- **Kanban App (`vikash.kanban.app`)**: a dedicated app in the app switcher that lists all boards across the Pi (for owners) or in the current scope, lets you create boards in any place, and opens any board inside the app.
- **Plain session delegation & communication**:
  - Assign an **existing** live Roam session to a card, or **spawn a plain new Roam session** (inheriting normal Roam session defaults—no worktrees or special git setup).
  - Automatically deliver a structured delegation message (`vikash.kanban.delegation` transcript entry with a direct link back to the board) containing the board ID, card ID, description, and optional instructions.
  - Inspect live run status (`idle` / `busy` / `failed` / `stopped`) and recent answers of a card's assigned session.
  - Send direct follow-up or mid-run steering messages (`steer: true`), or stop a busy assigned session (`stop_assignee`).
- **Project Manager (PM) agent per board**:
  - Assign an existing session or spawn a long-lived PM session on any board (Editor+), with a PM pill & sheet in the board toolbar (open chat, pause/resume notifications, change or remove PM).
  - Automatically injects a concise `<kanban_pm>` prompt section into the PM session so it knows which board(s) it manages across compactions and restarts.
  - Automatically notifies the PM (`followUp`, rendered as a clean `vikash.kanban.pm-update` transcript card, coalescing back-to-back writes within 1 second) whenever another agent moves a card to a different column, comments on a card, flags a card blocked, or a delegated agent's run transitions to `failed`. Ignores human owner edits, the PM's own edits, and paused boards.

## Roles & permissions

| Tick | Lowest role | Allows |
| --- | --- | --- |
| **Read** | Viewer | View columns, cards, comments, board PM, live session options, and assigned session status |
| **Edit cards** (`write`) | Participant | Create, edit, move, archive, delete, comment on, delegate, unassign, message, and stop assignees of cards |
| **Manage columns** (`manage`) | Editor | Assign/clear/pause the board's PM, and add, rename, reorder, set WIP limits on, and remove columns |

Creating a board requires **Editor** at the target place.

## Agent tools (`vikash__kanban__board`)

Available to agents behind Code Mode:

- `make({ workspace?, name, columns? })` — create a board (default columns: Backlog, Todo, In Progress, Review, Done)
- `read({ board, includeArchived?, columnId?, assigneeSession?, unassignedOnly?, blockedOnly?, priority?, label?, search? })` — inspect columns, filtered cards, and board PM
- `read_card({ board, cardId })` — read one card and its comment history
- `add_card({ board, columnId?, title, description?, priority?, labels?, blocked?, blockedReason?, assigneeSession?, reporterSession? })`
- `update_card({ board, cardId, title?, description?, priority?, labels?, blocked?, blockedReason?, archived?, reporterSession? })`
- `move_card({ board, cardId, columnId, position? })`
- `delete_card({ board, cardId })`
- `comment({ board, cardId, body })`
- `sessions({ board })` — list live Roam sessions available for delegation, with run status and whether you can message them
- `delegate({ board, cardId, target, instructions?, notify?, steer?, moveToColumnId?, requestId? })`
  - `target: { kind: "existing", session }` or `{ kind: "spawn", workspace?, name?, model?, location?, shared? }`
  - `location` (optional on `spawn`): `{ kind: "folder", location: { machine, folder } }`, `{ kind: "scratch", machine }`, or `null` (scratch folder on This device); omit to inherit workspace/session defaults.
- `unassign({ board, cardId })`
- `notify({ board, cardId, message, steer?, recordAsComment?, requestId? })` — send a follow-up (or `steer: true`) message directly to the assigned session
- `stop_assignee({ board, cardId })` — stop whatever run is active on the card's assigned session
- `assignee_status({ board, cardId, entries? })` — check the assigned session's live run state and optionally its recent answers
- `set_pm({ board, target?, paused? })` — assign (`{ kind: "existing", session }`), spawn (`{ kind: "spawn", name?, workspace?, model?, location?, shared? }`), clear (`{ kind: "clear" }`), or pause/resume the board's PM (Editor+)
- `add_column`, `update_column`, `reorder_columns`, `delete_column`

## Development

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```

## License

MIT — see [`LICENSE`](./LICENSE).
