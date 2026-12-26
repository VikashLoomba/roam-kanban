# Kanban

Kanban boards for Pi Roam so agents can orchestrate, delegate, and report on work across Roam sessions while owners keep a live overview of everything in flight. Intentionally plain and focused: no worktrees, git automation, or opinionated repo workflows.

## What it adds

- **Kanban board kind (`vikash.kanban.board`)**: a place-scoped content thing usable in Global, any Project/Workspace, or inside a Session. Openable beside chat, shareable via Roam roles, and `@`-mentionable in composers (expands to a compact column-by-column snapshot with card IDs, priorities, blockers, and assigned sessions).
- **Kanban App (`vikash.kanban.app`)**: a dedicated app in the app switcher that lists all boards across the Pi (for owners) or in the current scope, lets you create boards in any place, and opens any board inside the app.
- **Plain session delegation & communication**:
  - Assign an **existing** live Roam session to a card, or **spawn a plain new Roam session** (inheriting normal Roam session defaults—no worktrees or special git setup).
  - Automatically deliver a structured delegation message (`vikash.kanban.delegation` transcript entry with a direct link back to the board) containing the board ID, card ID, description, and optional instructions.
  - Inspect live run status (`idle` / `busy` / `failed` / `stopped`) and recent answers of a card's assigned session.
  - Send direct follow-up messages to the assigned agent session (optionally logged as a card comment).

## Roles & permissions

| Tick | Lowest role | Allows |
| --- | --- | --- |
| **Read** | Viewer | View columns, cards, comments, live session options, and assigned session status |
| **Edit cards** (`write`) | Participant | Create, edit, move, archive, delete, comment on, delegate, unassign, and message assignees of cards |
| **Manage columns** (`manage`) | Editor | Add, rename, reorder, set WIP limits on, and remove columns |

Creating a board requires **Editor** at the target place.

## Agent tools (`vikash__kanban__board`)

Available to agents behind Code Mode:

- `make({ workspace?, name, columns? })` — create a board (default columns: Backlog, Todo, In Progress, Review, Done)
- `read({ board, includeArchived?, columnId?, assigneeSession?, unassignedOnly?, blockedOnly?, priority?, label?, search? })` — inspect columns and filtered cards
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
- `notify({ board, cardId, message, steer?, recordAsComment?, requestId? })` — send a follow-up message directly to the assigned session
- `assignee_status({ board, cardId, entries? })` — check the assigned session's live run state and optionally its recent answers
- `add_column`, `update_column`, `reorder_columns`, `delete_column`

## Development

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```
