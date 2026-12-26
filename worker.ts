// The Kanban plugin on a session's worker: agent tools for creating, reading, updating, moving, commenting on,
// and delegating Kanban cards across Roam sessions, `<kanban_pm>` prompt context for PM sessions, and @-mention expansion.
import {
	agentTool,
	arr,
	bool,
	type Ctx,
	contribute,
	defineFacet,
	described,
	int,
	type JsonObject,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	type Reference,
	SessionId,
	str,
	union,
	until,
	Workspace,
	WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { chord, defineExtension, section, type ToolOutcome, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	getThingWith,
	HarnessPlugins,
	MAKER_NOTE,
	makeAsAgents,
	type SessionObjects,
	SessionSettings,
	shownText,
	thingTools,
	WORKSPACE_FROM,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { type Budget, thingMention } from "@earendil-works/pi-roam/v1/worker/mentions";
import {
	ADD_CARD_FIELDS,
	AssigneeStatus,
	BoardId,
	BoardKind,
	BoardPm,
	CARDS_MAX,
	CardId,
	COLUMN_NAME_MAX,
	COLUMNS_MAX,
	COMMENT_MAX,
	ColumnId,
	CommentId,
	DELEGATE_CARD_FIELDS,
	DelegateResult,
	KanbanCard,
	KanbanColumn,
	KanbanComment,
	MOVE_CARD_FIELDS,
	NOTIFY_ASSIGNEE_FIELDS,
	PmAssignments,
	type PmBoardInfo,
	Priority,
	SET_PM_FIELDS,
	SessionOption,
	SetPmResult,
	StopAssigneeResult,
	UPDATE_CARD_FIELDS,
} from "./contract.ts";
import { kanbanPlugin } from "./plugin.ts";

const OPEN = agentTool(Workspace.name, "open");
const BOARD_FROM = `\`board\` from ${agentTool(Workspace.name, "things")} or a make's answer`;

const INSTRUCTIONS = [
	"A Kanban board tracks tasks across columns (default: Backlog, Todo, In Progress, Review, Done) for agents and owners.",
	`Create a board with \`make\`, then show it to the person with ${OPEN}({ thing: board }).`,
	"Use `read` to inspect columns, cards, and the board's PM (filterable by column, assigned session, priority, label, or blocked status), and `read_card` to see full details + comment history.",
	"Use `add_card`, `update_card`, `move_card`, `comment`, and `delete_card` to keep work status accurate as tasks progress.",
	"Orchestration & delegation:",
	"- `sessions` lists live Roam sessions you can delegate to, with their current run state (`idle` / `busy` / `failed` / `stopped`) and whether you can message them.",
	'- `delegate` assigns a card to either an existing session (`{ kind: "existing", session }`) or spawns a plain new Roam session (`{ kind: "spawn", name?, workspace?, model?, location?, shared? }`). When spawning, omit `workspace` and `shared` to create a normal shared session right in your current project (inheriting the project\'s folder and defaults—no extra project role needed), or pass `location` (`{ kind: "folder", location: { machine, folder } }`, `{ kind: "scratch", machine }`, or `null`) to override the spawned session\'s working directory. Optionally moves the card to a column and sends the card context + instructions directly to that agent.',
	"- `assignee_status` checks the live run state and recent answers (`entries`) of whichever agent session is assigned to a card.",
	"- `notify` sends a follow-up (or `steer: true` mid-run) message directly to the agent session assigned to a card (and logs it as a card comment by default).",
	"- `stop_assignee` stops an active run on the agent session assigned to a card.",
	"- `unassign` clears a card's assignee without stopping or archiving the session.",
	"- `set_pm` (Manage columns / Editor) assigns an existing session, spawns a new PM session, clears the PM, or pauses/resumes automatic PM notifications on a board.",
	"When you are assigned a card, move it as you work, post updates with `comment`, flag blockers via `update_card({ blocked: true, blockedReason })`, and move it to Review or Done when finished.",
].join("\n");

const ENCODER = new TextEncoder();

function formatPmSection(boards: readonly PmBoardInfo[]): string {
	const lines = [
		"You are the Project Manager (PM) for the following Kanban board(s):",
		...boards.map(
			(b) =>
				`- "${b.name}" (board: ${b.board}, workspace: ${b.workspace})${b.paused ? " [notifications paused]" : ""}`,
		),
		"",
		"As PM, you are the owner's primary point of contact for this work: turn their intent into cards, delegate and steer workers (`delegate`, `notify` with `steer: true`, `stop_assignee`, `assignee_status`), and keep board status accurate.",
		"When you receive a Kanban PM update (a delegated agent moved a card, commented, flagged a blocker, or its run failed), check the card or agent, update the board or steer the worker if needed, and escalate to the owner when their decision is needed. Never send empty acknowledgements or thanks back to workers.",
	];
	return lines.join("\n");
}

function pmPromptSection(
	settings: { readonly value: SessionSettings | undefined | null },
	pmRef: Reference<typeof PmAssignments>,
) {
	return section("kanban_pm", ({ conversationId, shown }) => {
		const now = settings.value;
		const isMain = now?.known === true && now.main === conversationKey(conversationId);
		if (!isMain) return undefined;
		const boards = pmRef.boards.value;
		// Before the remote state first hydrates on a cold worker, preserve what was shown last so we never churn the prompt.
		if (boards === undefined) return shownText(shown, "kanban_pm");
		if (boards.length === 0) return undefined;
		return formatPmSection(boards);
	});
}

export default defineFacet((host) => {
	contribute(host, kanbanPlugin.id("agent"), (part) => {
		const session = part.registry(WorkerRuntime).value.session;
		const settings = part.registry(SessionSettings);
		const pmRef = part.get(PmAssignments, { session });

		part.contribute(HarnessPlugins, [
			defineExtension({
				name: kanbanPlugin.id("pm"),
				sections: [pmPromptSection(settings, pmRef)],
			}),
		]);

		thingTools(part, BoardKind, {
			description:
				"Kanban boards: track tasks across columns, coordinate work, and delegate/communicate with other Roam agent sessions.",
			instructions: INSTRUCTIONS,
			tools: ({ here }) => [
				makeBoard(here),
				readBoard(),
				readCard(),
				addCard(),
				updateCard(),
				moveCard(),
				deleteCard(),
				commentCard(),
				listSessions(),
				delegateCard(),
				unassignCard(),
				notifyAssignee(),
				stopAssignee(),
				assigneeStatus(),
				setPm(),
				addColumn(),
				updateColumn(),
				reorderColumns(),
				deleteColumn(),
			],
		});
		thingMention(part, BoardKind, { expand: expandBoardMention });
	});
});

/** Expands an `@`-mentioned Kanban board into a compact text summary within the mention budget. */
async function expandBoardMention(
	board: Reference<typeof BoardKind.contract>,
	budget: Budget,
	ctx: Ctx<PiRoamPrincipal>,
) {
	const read = withTicks(board, "read");
	if (read === undefined) return { kind: "unavailable" } as const;
	const [{ columns, cards }, pm] = await Promise.all([
		read.readBoard({ includeArchived: false }, ctx),
		until(read.pm, (v) => v !== undefined, ctx),
	]);
	const byCol = new Map<string, KanbanCard[]>();
	for (const col of columns) byCol.set(col.id, []);
	for (const card of cards) {
		const bucket = byCol.get(card.columnId);
		if (bucket) bucket.push(card);
	}

	const pmNote = pm !== null ? `, PM: ${pm.label || pm.session} (${pm.session})${pm.paused ? " [paused]" : ""}` : "";
	const lines: string[] = [`Board snapshot (${columns.length} columns, ${cards.length} active cards${pmNote}):`];
	for (const col of columns) {
		const list = (byCol.get(col.id) ?? []).sort((a, b) => a.position - b.position);
		const wip = col.wipLimit !== null ? ` [WIP ${list.length}/${col.wipLimit}]` : ` (${list.length})`;
		lines.push(`\n## ${col.name}${wip} [col:${col.id}]`);
		if (list.length === 0) {
			lines.push("- (empty)");
			continue;
		}
		for (const card of list) {
			const flags: string[] = [];
			if (card.priority !== "normal") flags.push(card.priority);
			if (card.blocked) flags.push(card.blockedReason ? `BLOCKED: ${card.blockedReason}` : "BLOCKED");
			if (card.assignee !== null) {
				flags.push(`assigned:${card.assignee.label || card.assignee.session} (${card.assignee.session})`);
			}
			if (card.labels.length > 0) flags.push(`labels:${card.labels.join(",")}`);
			const suffix = flags.length > 0 ? ` — ${flags.join(" | ")}` : "";
			lines.push(`- [${card.id}] ${card.title}${suffix}`);
		}
	}

	const kept: string[] = [];
	let bytes = 0;
	for (const line of lines) {
		const len = ENCODER.encode(line).length + 1;
		if (bytes + len > budget.bytes || kept.length >= budget.lines - 1) break;
		bytes += len;
		kept.push(line);
	}
	const content = [{ type: "text" as const, text: kept.join("\n") }];
	if (kept.length === lines.length) return { kind: "expanded", content } as const;
	const cut = `${lines.length - kept.length} more lines; ${agentTool(BoardKind.name, "read")} gives the whole board`;
	return { kind: "expanded", content, cut } as const;
}

function madeBoardSubject(_args: object, outcome: ToolOutcome | undefined): JsonObject {
	const answer = outcome?.structuredOutput;
	const board = answer !== null && typeof answer === "object" && !Array.isArray(answer) ? answer.board : undefined;
	return typeof board === "string" ? { board } : {};
}

function makeBoard(here: SessionObjects["here"]) {
	return defineTool({
		name: "make",
		description:
			`Creates a Kanban board in your session or in a place (${WORKSPACE_FROM}). ` +
			`Optional \`columns\` sets custom column names (defaults to Backlog, Todo, In Progress, Review, Done). ` +
			`Answers \`{ board }\`. Show it beside the chat with ${OPEN}({ thing: board }). ${MAKER_NOTE}`,
		parameters: obj({
			workspace: opt(described(WorkspaceId, "Target workspace id; omit to create in your current session.")),
			name: described(str({ min: 1, max: 200 }), "Board name."),
			columns: opt(
				described(
					arr(str({ min: 1, max: COLUMN_NAME_MAX }), { min: 1, max: COLUMNS_MAX }),
					"Optional initial column names.",
				),
			),
		}),
		structuredOutputSchema: obj({ board: BoardId }),
		subject: madeBoardSubject,
		execute: async ({ workspace, name, columns }, _api, context) => {
			const input = columns === undefined ? {} : { columns };
			const board = await chord((ctx) => makeAsAgents(here, workspace, BoardKind, { name, input }, ctx), context);
			return answered({ board });
		},
	});
}

function readBoard() {
	return defineTool({
		name: "read",
		description: `Reads a Kanban board's columns and cards (${BOARD_FROM}), with optional filters by column, assignee session, priority, label, blocked status, or search text.`,
		parameters: obj({
			board: BoardId,
			includeArchived: opt(described(bool(), "Include archived cards (default: false).")),
			columnId: opt(described(ColumnId, "Filter cards to one column.")),
			assigneeSession: opt(described(SessionId, "Filter cards assigned to this Roam session.")),
			unassignedOnly: opt(described(bool(), "Only return cards with no assigned session.")),
			blockedOnly: opt(described(bool(), "Only return blocked cards.")),
			priority: opt(described(Priority, "Filter cards by priority.")),
			label: opt(described(str({ min: 1, max: 40 }), "Filter cards carrying this label.")),
			search: opt(described(str({ min: 1, max: 200 }), "Case-insensitive substring filter on title/description.")),
		}),
		structuredOutputSchema: obj({
			columns: arr(KanbanColumn),
			cards: arr(KanbanCard),
			pm: union([BoardPm, nul()]),
		}),
		replay: "safe",
		execute: async (
			{ board, includeArchived, columnId, assigneeSession, unassignedOnly, blockedOnly, priority, label, search },
			_api,
			context,
		) => {
			const data = await chord(async (ctx) => {
				const ref = await getThingWith(BoardKind, board, "read", ctx);
				const [snapshot, pm] = await Promise.all([
					ref.readBoard(includeArchived === undefined ? {} : { includeArchived }, ctx),
					until(ref.pm, (v) => v !== undefined, ctx),
				]);
				return { ...snapshot, pm };
			}, context);
			const needle = search?.trim().toLowerCase();
			const filtered = data.cards.filter((card) => {
				if (columnId !== undefined && card.columnId !== columnId) return false;
				if (assigneeSession !== undefined && card.assignee?.session !== assigneeSession) return false;
				if (unassignedOnly === true && card.assignee !== null) return false;
				if (blockedOnly === true && !card.blocked) return false;
				if (priority !== undefined && card.priority !== priority) return false;
				if (label !== undefined && !card.labels.includes(label)) return false;
				if (
					needle !== undefined &&
					needle.length > 0 &&
					!card.title.toLowerCase().includes(needle) &&
					!card.description.toLowerCase().includes(needle)
				) {
					return false;
				}
				return true;
			});
			return answered({ columns: data.columns, cards: filtered, pm: data.pm });
		},
	});
}

function readCard() {
	return defineTool({
		name: "read-card",
		description: `Reads one Kanban card and all of its comments (${BOARD_FROM}).`,
		parameters: obj({ board: BoardId, cardId: CardId }),
		structuredOutputSchema: obj({ card: KanbanCard, comments: arr(KanbanComment) }),
		replay: "safe",
		execute: async ({ board, cardId }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(BoardKind, board, "read", ctx)).readCard({ cardId }, ctx),
					context,
				),
			),
	});
}

function addCard() {
	return defineTool({
		name: "add-card",
		description: `Adds a new card to a Kanban board (${BOARD_FROM}). Omit \`columnId\` to place it in the first column.`,
		parameters: obj({
			board: BoardId,
			...ADD_CARD_FIELDS,
		}),
		structuredOutputSchema: obj({ card: KanbanCard }),
		execute: async ({ board, ...input }, _api, context) => {
			const card = await chord(
				async (ctx) => (await getThingWith(BoardKind, board, "write", ctx)).addCard(input, ctx),
				context,
			);
			return answered({ card });
		},
	});
}

function updateCard() {
	return defineTool({
		name: "update-card",
		description: `Updates fields on an existing Kanban card (${BOARD_FROM}); omitted fields stay unchanged.`,
		parameters: obj({
			board: BoardId,
			...UPDATE_CARD_FIELDS,
		}),
		structuredOutputSchema: obj({ card: KanbanCard }),
		execute: async ({ board, ...input }, _api, context) => {
			const card = await chord(
				async (ctx) => (await getThingWith(BoardKind, board, "write", ctx)).updateCard(input, ctx),
				context,
			);
			return answered({ card });
		},
	});
}

function moveCard() {
	return defineTool({
		name: "move-card",
		description: `Moves a card to another column and/or position on a Kanban board (${BOARD_FROM}).`,
		parameters: obj({
			board: BoardId,
			...MOVE_CARD_FIELDS,
		}),
		structuredOutputSchema: obj({ card: KanbanCard }),
		execute: async ({ board, ...input }, _api, context) => {
			const card = await chord(
				async (ctx) => (await getThingWith(BoardKind, board, "write", ctx)).moveCard(input, ctx),
				context,
			);
			return answered({ card });
		},
	});
}

function deleteCard() {
	return defineTool({
		name: "delete-card",
		description: `Permanently deletes a card and its comments from a Kanban board (${BOARD_FROM}).`,
		parameters: obj({ board: BoardId, cardId: CardId }),
		structuredOutputSchema: obj({}),
		execute: async ({ board, cardId }, _api, context) => {
			await chord(
				async (ctx) => (await getThingWith(BoardKind, board, "write", ctx)).deleteCard({ cardId }, ctx),
				context,
			);
			return answered({});
		},
	});
}

function commentCard() {
	return defineTool({
		name: "comment",
		description: `Posts a status update, handoff note, or question on a Kanban card (${BOARD_FROM}).`,
		parameters: obj({
			board: BoardId,
			cardId: CardId,
			body: described(str({ min: 1, max: COMMENT_MAX }), "Comment text."),
		}),
		structuredOutputSchema: obj({ comment: KanbanComment }),
		execute: async ({ board, cardId, body }, _api, context) => {
			const comment = await chord(
				async (ctx) => (await getThingWith(BoardKind, board, "write", ctx)).addComment({ cardId, body }, ctx),
				context,
			);
			return answered({ comment });
		},
	});
}

function listSessions() {
	return defineTool({
		name: "sessions",
		description:
			`Lists live Roam agent sessions visible for delegation from a Kanban board (${BOARD_FROM}), ` +
			"including each session's id, name, live run state (`idle`/`busy`/`failed`/`stopped`), and whether you can message it.",
		parameters: obj({ board: BoardId }),
		structuredOutputSchema: obj({ sessions: arr(SessionOption) }),
		replay: "safe",
		execute: async ({ board }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(BoardKind, board, "read", ctx)).listSessions({}, ctx),
					context,
				),
			),
	});
}

function delegateCard() {
	return defineTool({
		name: "delegate",
		description:
			`Delegates a Kanban card (${BOARD_FROM}) to an existing Roam session (\`target: { kind: "existing", session }\`) ` +
			`or spawns a plain new Roam session (\`target: { kind: "spawn", name?, workspace?, model?, location?, shared? }\`). ` +
			"When spawning, omit `workspace` to create the new session in your current project/board workspace with its folder and defaults (no Admin/Editor role on the project required), and leave `shared` omitted/true unless you are Admin there. " +
			'Optional `location` overrides where the spawned session works: `{ kind: "folder", location: { machine, folder } }`, `{ kind: "scratch", machine }`, or `null` (scratch folder on This device); omit `location` to inherit workspace/session defaults. ' +
			"Optionally moves the card to `moveToColumnId` and sends the card context + `instructions` to the assigned agent (`notify: true` by default).",
		parameters: obj({
			board: BoardId,
			...DELEGATE_CARD_FIELDS,
		}),
		structuredOutputSchema: DelegateResult,
		execute: async ({ board, ...input }, api, context) => {
			const requestId = input.requestId ?? String(api.taskId);
			return answered(
				await chord(
					async (ctx) =>
						(await getThingWith(BoardKind, board, "write", ctx)).delegateCard({ ...input, requestId }, ctx),
					context,
				),
			);
		},
	});
}

function unassignCard() {
	return defineTool({
		name: "unassign",
		description: `Unassigns the agent session from a Kanban card (${BOARD_FROM}) without stopping or archiving the session.`,
		parameters: obj({ board: BoardId, cardId: CardId }),
		structuredOutputSchema: obj({ card: KanbanCard }),
		execute: async ({ board, cardId }, _api, context) => {
			const card = await chord(
				async (ctx) => (await getThingWith(BoardKind, board, "write", ctx)).unassignCard({ cardId }, ctx),
				context,
			);
			return answered({ card });
		},
	});
}

function notifyAssignee() {
	return defineTool({
		name: "notify",
		description:
			`Sends a follow-up message directly to the agent session currently assigned to a Kanban card (${BOARD_FROM}), ` +
			"and logs the message as a card comment by default (`recordAsComment: true`).",
		parameters: obj({
			board: BoardId,
			...NOTIFY_ASSIGNEE_FIELDS,
		}),
		structuredOutputSchema: obj({ session: SessionId, commentId: opt(CommentId) }),
		execute: async ({ board, ...input }, api, context) => {
			const requestId = input.requestId ?? String(api.taskId);
			return answered(
				await chord(
					async (ctx) =>
						(await getThingWith(BoardKind, board, "write", ctx)).notifyAssignee({ ...input, requestId }, ctx),
					context,
				),
			);
		},
	});
}

function stopAssignee() {
	return defineTool({
		name: "stop-assignee",
		description:
			`Stops whatever run is currently active on the Roam agent session assigned to a Kanban card (${BOARD_FROM}). ` +
			"Answers `{ session, stopped }` (`stopped: false` if the worker was already idle).",
		parameters: obj({ board: BoardId, cardId: CardId }),
		structuredOutputSchema: StopAssigneeResult,
		execute: async ({ board, cardId }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(BoardKind, board, "write", ctx)).stopAssignee({ cardId }, ctx),
					context,
				),
			),
	});
}

function setPm() {
	return defineTool({
		name: "set-pm",
		description:
			`Assigns, spawns, clears, or pauses/resumes the Project Manager (PM) session on a Kanban board (${BOARD_FROM}). ` +
			"Needs Manage columns (Editor). The PM receives automatic follow-up notifications when other agents move a card, comment, mark it blocked, or fail.",
		parameters: obj({
			board: BoardId,
			...SET_PM_FIELDS,
		}),
		structuredOutputSchema: SetPmResult,
		execute: async ({ board, ...input }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(BoardKind, board, "manage", ctx)).setPm(input, ctx),
					context,
				),
			),
	});
}

function assigneeStatus() {
	return defineTool({
		name: "assignee-status",
		description:
			`Checks the live status of the Roam session assigned to a Kanban card (${BOARD_FROM}): ` +
			"whether it is unassigned, gone/archived, or live (with its run state and, when `entries` is given, its latest final answers).",
		parameters: obj({
			board: BoardId,
			cardId: CardId,
			entries: opt(
				described(
					int({ min: 1, max: 20 }),
					"Optionally read up to N newest transcript entries for recent answers.",
				),
			),
		}),
		structuredOutputSchema: AssigneeStatus,
		replay: "safe",
		execute: async ({ board, cardId, entries }, _api, context) =>
			answered(
				await chord(
					async (ctx) =>
						(await getThingWith(BoardKind, board, "read", ctx)).assigneeStatus(
							entries === undefined ? { cardId } : { cardId, entries },
							ctx,
						),
					context,
				),
			),
	});
}

function addColumn() {
	return defineTool({
		name: "add-column",
		description: `Adds a column to a Kanban board (${BOARD_FROM}). Needs Manage columns (Editor).`,
		parameters: obj({
			board: BoardId,
			name: str({ min: 1, max: COLUMN_NAME_MAX }),
			wipLimit: opt(union([int({ min: 1, max: CARDS_MAX }), nul()])),
		}),
		structuredOutputSchema: obj({ column: KanbanColumn }),
		execute: async ({ board, name, wipLimit }, _api, context) => {
			const column = await chord(
				async (ctx) =>
					(await getThingWith(BoardKind, board, "manage", ctx)).addColumn(
						wipLimit === undefined ? { name } : { name, wipLimit },
						ctx,
					),
				context,
			);
			return answered({ column });
		},
	});
}

function updateColumn() {
	return defineTool({
		name: "update-column",
		description: `Renames a column or updates its WIP limit on a Kanban board (${BOARD_FROM}). Needs Manage columns (Editor).`,
		parameters: obj({
			board: BoardId,
			columnId: ColumnId,
			name: opt(str({ min: 1, max: COLUMN_NAME_MAX })),
			wipLimit: opt(union([int({ min: 1, max: CARDS_MAX }), nul()])),
		}),
		structuredOutputSchema: obj({ column: KanbanColumn }),
		execute: async ({ board, columnId, name, wipLimit }, _api, context) => {
			const column = await chord(
				async (ctx) =>
					(await getThingWith(BoardKind, board, "manage", ctx)).updateColumn(
						{
							columnId,
							...(name === undefined ? {} : { name }),
							...(wipLimit === undefined ? {} : { wipLimit }),
						},
						ctx,
					),
				context,
			);
			return answered({ column });
		},
	});
}

function reorderColumns() {
	return defineTool({
		name: "reorder-columns",
		description: `Sets the display order of columns on a Kanban board (${BOARD_FROM}). Needs Manage columns (Editor).`,
		parameters: obj({
			board: BoardId,
			columnIds: arr(ColumnId, { min: 1, max: COLUMNS_MAX }),
		}),
		structuredOutputSchema: obj({ columns: arr(KanbanColumn) }),
		execute: async ({ board, columnIds }, _api, context) => {
			const columns = await chord(
				async (ctx) => (await getThingWith(BoardKind, board, "manage", ctx)).reorderColumns({ columnIds }, ctx),
				context,
			);
			return answered({ columns });
		},
	});
}

function deleteColumn() {
	return defineTool({
		name: "delete-column",
		description: `Removes a column from a Kanban board (${BOARD_FROM}). Pass \`moveCardsTo\` if the column currently holds cards. Needs Manage columns (Editor).`,
		parameters: obj({
			board: BoardId,
			columnId: ColumnId,
			moveCardsTo: opt(ColumnId),
		}),
		structuredOutputSchema: obj({}),
		execute: async ({ board, columnId, moveCardsTo }, _api, context) => {
			await chord(
				async (ctx) =>
					(await getThingWith(BoardKind, board, "manage", ctx)).deleteColumn(
						moveCardsTo === undefined ? { columnId } : { columnId, moveCardsTo },
						ctx,
					),
				context,
			);
			return answered({});
		},
	});
}
