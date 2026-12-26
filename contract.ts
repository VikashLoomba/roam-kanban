// The Kanban board kind (`vikash.kanban.board`), its app, view, transcript entry, and data schemas.
// Data only: every facet imports this module.
import {
	arr,
	type Brand,
	bool,
	Caller,
	defineSummary,
	described,
	EpochMs,
	editor,
	type IdOf,
	int,
	listOf,
	lit,
	method,
	nul,
	obj,
	oneOf,
	opt,
	participant,
	Server,
	SessionId,
	type Static,
	str,
	union,
	viewer,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	ControlAnswer,
	LocationChoiceInputOrNull,
	ModelChoiceOrNull,
	SAID_MAX,
} from "@earendil-works/pi-roam/v1/sessions";
import { messages } from "./messages.ts";
import { kanbanPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** Hard bounds keeping one board's lists and wire frames fast and bounded. */
export const COLUMNS_MAX = 20;
export const CARDS_MAX = 1_000;
export const COMMENTS_PER_CARD_MAX = 200;
export const LABELS_PER_CARD_MAX = 16;
export const LABEL_LEN_MAX = 40;
export const TITLE_MAX = 240;
export const DESCRIPTION_MAX = 32_000;
export const BLOCKED_REASON_MAX = 500;
export const COMMENT_MAX = 8_000;
export const COLUMN_NAME_MAX = 80;
export const MESSAGE_MAX = SAID_MAX;

/** A column's id on a board. */
export type ColumnId = Brand<string, "vikash.kanban.column">;
export const ColumnId = str<ColumnId>({ min: 1, max: 64 });

/** A card's id on a board. */
export type CardId = Brand<string, "vikash.kanban.card">;
export const CardId = str<CardId>({ min: 1, max: 64 });

/** A comment's id on a card. */
export type CommentId = Brand<string, "vikash.kanban.comment">;
export const CommentId = str<CommentId>({ min: 1, max: 64 });

/** Default columns created on a brand new board when `input.columns` is omitted. */
export const DEFAULT_COLUMNS: readonly string[] = ["Backlog", "Todo", "In Progress", "Review", "Done"];

/** Card priority levels. */
export const PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export const Priority = oneOf(...PRIORITIES);
export type Priority = Static<typeof Priority>;

/** A column on a Kanban board. */
export const KanbanColumn = obj({
	id: ColumnId,
	name: str({ min: 1, max: COLUMN_NAME_MAX }),
	position: int({ min: 0 }),
	wipLimit: union([int({ min: 1, max: CARDS_MAX }), nul()]),
});
export type KanbanColumn = Static<typeof KanbanColumn>;

/** Who owns/works a card: a Roam session (an agent) or unassigned (`null`). */
export const Assignee = obj({
	session: SessionId,
	/** Cached display label at assignment time; live name is resolved from the workspace when reachable. */
	label: str({ max: 200 }),
	assignedAt: EpochMs,
	assignedBy: Caller,
	/** When a delegation prompt or message was last sent to this session for this card, or `null`. */
	lastNotifiedAt: union([EpochMs, nul()]),
});
export type Assignee = Static<typeof Assignee>;

/** The Project Manager (PM) session assigned to a board, or `null` when none is set. */
export const BoardPm = obj({
	session: SessionId,
	/** Cached display label at assignment time; live name is resolved from the workspace when reachable. */
	label: str({ max: 200 }),
	assignedAt: EpochMs,
	assignedBy: Caller,
	/** When true, automatic PM notifications for agent card updates/comments/failures are paused. */
	paused: bool(),
});
export type BoardPm = Static<typeof BoardPm>;

/** A card on a Kanban board. */
export const KanbanCard = obj({
	id: CardId,
	columnId: ColumnId,
	position: int({ min: 0 }),
	title: str({ min: 1, max: TITLE_MAX }),
	description: str({ max: DESCRIPTION_MAX }),
	priority: Priority,
	labels: arr(str({ min: 1, max: LABEL_LEN_MAX }), { max: LABELS_PER_CARD_MAX }),
	blocked: bool(),
	blockedReason: str({ max: BLOCKED_REASON_MAX }),
	archived: bool(),
	assignee: union([Assignee, nul()]),
	/** Optional session that delegated/created this card so workers know whom to report back to. */
	reporterSession: union([SessionId, nul()]),
	createdBy: Caller,
	createdAt: EpochMs,
	updatedAt: EpochMs,
	commentCount: int({ min: 0 }),
});
export type KanbanCard = Static<typeof KanbanCard>;

/** A comment / status update on a card. */
export const KanbanComment = obj({
	id: CommentId,
	cardId: CardId,
	author: Caller,
	/** Resolved display name recorded at creation time (person name, session name, or empty). */
	authorName: str({ max: 200 }),
	body: str({ min: 1, max: COMMENT_MAX }),
	createdAt: EpochMs,
});
export type KanbanComment = Static<typeof KanbanComment>;

/** One live session option that can be assigned or messaged from a board. */
export const SessionOption = obj({
	session: SessionId,
	name: str(),
	parent: union([WorkspaceId, nul()]),
	isPrivate: bool(),
	run: oneOf("idle", "busy", "failed", "stopped"),
	/** Whether the caller can send a message to this session directly right now. */
	canMessage: bool(),
});
export type SessionOption = Static<typeof SessionOption>;

/** Live status snapshot of the session assigned to a card. */
export const AssigneeStatus = union([
	obj({
		kind: lit("unassigned"),
	}),
	obj({
		kind: lit("gone"),
		session: SessionId,
		label: str(),
	}),
	obj({
		kind: lit("live"),
		session: SessionId,
		name: str(),
		isPrivate: bool(),
		run: oneOf("idle", "busy", "failed", "stopped"),
		canMessage: bool(),
		control: opt(ControlAnswer),
	}),
]);
export type AssigneeStatus = Static<typeof AssigneeStatus>;

/** Board summary schema reused by `BoardSummary` and store contracts. */
export const BoardSummarySchema = obj({
	cards: int({ min: 0 }),
	assigned: int({ min: 0 }),
	blocked: int({ min: 0 }),
	columns: int({ min: 0 }),
});

/** Board summary published into the things layer for fast listings in the Kanban App. */
export const BoardSummary = defineSummary({
	version: 1,
	schema: BoardSummarySchema,
	fields: ["cards", "assigned", "blocked", "columns"],
});
export type BoardSummary = Static<typeof BoardSummarySchema>;

/** Fields for creating a new card (shared between contract method and agent tool). */
export const ADD_CARD_FIELDS = {
	columnId: opt(described(ColumnId, "Column id to place the card in (defaults to the board's first column).")),
	title: described(str({ min: 1, max: TITLE_MAX }), "Short card title."),
	description: opt(described(str({ max: DESCRIPTION_MAX }), "Detailed description, context, or acceptance criteria.")),
	priority: opt(described(Priority, "Priority: low, normal, high, or urgent (default: normal).")),
	labels: opt(described(arr(str({ min: 1, max: LABEL_LEN_MAX }), { max: LABELS_PER_CARD_MAX }), "Short tags.")),
	blocked: opt(described(bool(), "Whether the card is currently blocked.")),
	blockedReason: opt(described(str({ max: BLOCKED_REASON_MAX }), "Why the card is blocked.")),
	assigneeSession: opt(described(SessionId, "Optional Roam session id to assign immediately (no message sent).")),
	reporterSession: opt(described(SessionId, "Optional session id to report back to (defaults to caller session).")),
};

/** Input when making a new card. */
export const AddCardInput = obj(ADD_CARD_FIELDS);
export type AddCardInput = Static<typeof AddCardInput>;

/** Fields for partial update to an existing card. */
export const UPDATE_CARD_FIELDS = {
	cardId: described(CardId, "The card's id."),
	title: opt(str({ min: 1, max: TITLE_MAX })),
	description: opt(str({ max: DESCRIPTION_MAX })),
	priority: opt(Priority),
	labels: opt(arr(str({ min: 1, max: LABEL_LEN_MAX }), { max: LABELS_PER_CARD_MAX })),
	blocked: opt(bool()),
	blockedReason: opt(str({ max: BLOCKED_REASON_MAX })),
	archived: opt(bool()),
	reporterSession: opt(union([SessionId, nul()])),
};

/** Partial update to an existing card; omitted fields are preserved. */
export const UpdateCardInput = obj(UPDATE_CARD_FIELDS);
export type UpdateCardInput = Static<typeof UpdateCardInput>;

/** Fields for moving a card. */
export const MOVE_CARD_FIELDS = {
	cardId: described(CardId, "The card's id."),
	columnId: described(ColumnId, "Target column id."),
	position: opt(described(int({ min: 0 }), "0-based index within the target column (default: end of column).")),
};

/** Move a card to a column and/or index position (0-based; omitted or past end puts it at the end). */
export const MoveCardInput = obj(MOVE_CARD_FIELDS);
export type MoveCardInput = Static<typeof MoveCardInput>;

/** Delegation target shape in v1 (before `location` on `spawn`). Kept for `BoardKindV1` contract history. */
const DelegateTargetV1 = union([
	obj({
		kind: lit("existing"),
		session: described(SessionId, "Existing live Roam session id to assign."),
	}),
	obj({
		kind: lit("spawn"),
		workspace: opt(
			described(
				WorkspaceId,
				"Container workspace where the new session will be created (defaults to the board's place or its parent if the board lives in a session).",
			),
		),
		name: opt(described(str({ min: 1, max: 200 }), "Name for the new session (defaults to the card title).")),
		model: opt(ModelChoiceOrNull),
		shared: opt(
			described(
				bool(),
				"Whether the new session is shared (default: true so owner and board collaborators can view it).",
			),
		),
	}),
]);

const DelegateCardInputV1 = obj({
	cardId: described(CardId, "The card's id."),
	target: DelegateTargetV1,
	instructions: opt(described(str({ max: 16_000 }), "Extra task instructions included in the delegation message.")),
	notify: opt(described(bool(), "Whether to send a delegation message to the assigned session (default: true).")),
	steer: opt(
		described(bool(), "When notifying a busy session, steer its active run instead of queuing as follow-up."),
	),
	moveToColumnId: opt(
		described(ColumnId, "Optional column id to move the card into upon delegation (e.g. Todo or In Progress)."),
	),
	requestId: opt(described(str({ min: 1, max: 160 }), "Idempotency key so retried notifications deliver once.")),
});

/** Delegation mode: assign an existing session or spawn a plain new Roam session. */
export const DelegateTarget = union([
	obj({
		kind: lit("existing"),
		session: described(SessionId, "Existing live Roam session id to assign."),
	}),
	obj({
		kind: lit("spawn"),
		workspace: opt(
			described(
				WorkspaceId,
				"Container workspace where the new session will be created (defaults to the board's place or its parent if the board lives in a session).",
			),
		),
		name: opt(described(str({ min: 1, max: 200 }), "Name for the new session (defaults to the card title).")),
		model: opt(ModelChoiceOrNull),
		location: opt(
			described(
				LocationChoiceInputOrNull,
				'Where the spawned session works: `{ kind: "folder", location: { machine, folder } }`, `{ kind: "scratch", machine }`, or `null` (scratch folder on This device). Omit to inherit workspace/session defaults.',
			),
		),
		shared: opt(
			described(
				bool(),
				"Whether the new session is shared (default: true so owner and board collaborators can view it).",
			),
		),
	}),
]);
export type DelegateTarget = Static<typeof DelegateTarget>;

/** Fields for delegating a card. */
export const DELEGATE_CARD_FIELDS = {
	cardId: described(CardId, "The card's id."),
	target: DelegateTarget,
	instructions: opt(described(str({ max: 16_000 }), "Extra task instructions included in the delegation message.")),
	notify: opt(described(bool(), "Whether to send a delegation message to the assigned session (default: true).")),
	steer: opt(
		described(bool(), "When notifying a busy session, steer its active run instead of queuing as follow-up."),
	),
	moveToColumnId: opt(
		described(ColumnId, "Optional column id to move the card into upon delegation (e.g. Todo or In Progress)."),
	),
	requestId: opt(described(str({ min: 1, max: 160 }), "Idempotency key so retried notifications deliver once.")),
};

/** Delegate a card to an agent session, optionally delivering a delegation prompt immediately. */
export const DelegateCardInput = obj(DELEGATE_CARD_FIELDS);
export type DelegateCardInput = Static<typeof DelegateCardInput>;

/** Result of delegating a card. */
export const DelegateResult = obj({
	card: KanbanCard,
	session: SessionId,
	sessionName: str(),
	spawned: bool(),
	notified: bool(),
	note: opt(str()),
});
export type DelegateResult = Static<typeof DelegateResult>;

/** Fields for messaging the session currently assigned to a card. */
export const NOTIFY_ASSIGNEE_FIELDS = {
	cardId: described(CardId, "The card's id."),
	message: described(str({ min: 1, max: MESSAGE_MAX }), "Message to send to the assigned agent session."),
	steer: opt(described(bool(), "true: steer the active run instead of queuing after it.")),
	recordAsComment: opt(described(bool(), "Also log this message as a comment on the card (default: true).")),
	requestId: opt(described(str({ min: 1, max: 160 }), "Idempotency key so retries deliver once.")),
};

/** Send a direct message to the session currently assigned to a card. */
export const NotifyAssigneeInput = obj(NOTIFY_ASSIGNEE_FIELDS);
export type NotifyAssigneeInput = Static<typeof NotifyAssigneeInput>;

/** Target for setting or clearing a board's Project Manager (PM) session. */
export const SetPmTarget = union([
	obj({
		kind: lit("existing"),
		session: described(SessionId, "Existing live Roam session id to assign as the board's PM."),
	}),
	obj({
		kind: lit("spawn"),
		workspace: opt(
			described(
				WorkspaceId,
				"Container workspace where the PM session will be created (defaults to the board's place or its parent if the board lives in a session).",
			),
		),
		name: opt(described(str({ min: 1, max: 200 }), 'Name for the new PM session (defaults to "<Board Name> PM").')),
		model: opt(ModelChoiceOrNull),
		location: opt(
			described(
				LocationChoiceInputOrNull,
				'Where the PM session works: `{ kind: "folder", location: { machine, folder } }`, `{ kind: "scratch", machine }`, or `null` (scratch folder on This device). Omit to inherit workspace/session defaults.',
			),
		),
		shared: opt(
			described(
				bool(),
				"Whether the PM session is shared (default: true so owner and collaborators can view and message it).",
			),
		),
	}),
	obj({
		kind: lit("clear"),
	}),
]);
export type SetPmTarget = Static<typeof SetPmTarget>;

/** Fields for updating a board's Project Manager (assign, spawn, clear, or pause/resume notifications). */
export const SET_PM_FIELDS = {
	target: opt(SetPmTarget),
	paused: opt(described(bool(), "Pause (`true`) or resume (`false`) automatic PM notifications on this board.")),
};

/** Update a board's PM assignment and/or notification pause state. */
export const SetPmInput = obj(SET_PM_FIELDS);
export type SetPmInput = Static<typeof SetPmInput>;

/** Result of updating a board's PM assignment. */
export const SetPmResult = obj({
	pm: union([BoardPm, nul()]),
	spawned: bool(),
});
export type SetPmResult = Static<typeof SetPmResult>;

/** Result of stopping the agent session assigned to a card. */
export const StopAssigneeResult = obj({
	session: SessionId,
	stopped: bool(),
});
export type StopAssigneeResult = Static<typeof StopAssigneeResult>;

/** One event included in a coalesced PM notification for a card. */
export const PmUpdateEvent = union([
	obj({
		kind: lit("moved"),
		fromColumn: str(),
		toColumn: str(),
	}),
	obj({
		kind: lit("commented"),
		body: str(),
	}),
	obj({
		kind: lit("blocked"),
		blocked: bool(),
		reason: str(),
	}),
	obj({
		kind: lit("failed"),
		reason: str(),
	}),
]);
export type PmUpdateEvent = Static<typeof PmUpdateEvent>;

/** Transcript entry payload when a Kanban delegation or message is delivered to a session. */
export type DelegationEntryData = {
	readonly board: BoardId;
	readonly boardWorkspace: WorkspaceId;
	readonly boardName: string;
	readonly cardId: CardId;
	readonly cardTitle: string;
	readonly columnName: string;
	readonly message: string;
};

/** Transcript entry drawn in a session when a Kanban card is delegated or nudged. */
export const DelegationEntry = kanbanPlugin.entry<DelegationEntryData>("delegation");

/** Transcript entry payload when Kanban notifies a board's PM about delegated agent activity or failure. */
export type PmUpdateEntryData = {
	board: BoardId;
	boardWorkspace: WorkspaceId;
	boardName: string;
	cardId: CardId;
	cardTitle: string;
	columnName: string;
	actorSession: SessionId;
	actorName: string;
	events: PmUpdateEvent[];
};

/** Transcript entry drawn in a PM session when a delegated agent moves/comments/blocks a card or fails. */
export const PmUpdateEntry = kanbanPlugin.entry<PmUpdateEntryData>("pm-update");

/** The Kanban board's default view id (`vikash.kanban.board`). */
export const BoardView = kanbanPlugin.view("board");

/** The Kanban standalone app id (`vikash.kanban.app`). */
export const KanbanApp = kanbanPlugin.app("app");

/** Version 1 of `BoardKind` (before optional `location` on `delegateCard`'s `spawn` target). */
export const BoardKindV1 = kanbanPlugin.thing("board", {
	version: 1,
	make: { atLeast: editor },
	summary: BoardSummary,
	state: {
		/** Board's columns in display order. */
		columns: listOf(KanbanColumn),
		/** Board's cards ordered by column and position. */
		cards: listOf(KanbanCard),
	},
	methods: {
		// Read methods
		/** Snapshot of the whole board (columns + cards, optionally including archived cards). */
		readBoard: method(
			obj({ includeArchived: opt(bool()) }),
			obj({ columns: arr(KanbanColumn), cards: arr(KanbanCard) }),
		),
		/** Reads one card with all of its comments, oldest first. */
		readCard: method(obj({ cardId: CardId }), obj({ card: KanbanCard, comments: arr(KanbanComment) })),
		/** Lists live sessions visible to the caller for delegation / lookup. */
		listSessions: method(obj({}), obj({ sessions: arr(SessionOption) })),
		/** Inspects the live status and (optionally) recent answers of the session assigned to a card. */
		assigneeStatus: method(obj({ cardId: CardId, entries: opt(int({ min: 1, max: 20 })) }), AssigneeStatus),

		// Card write methods (Participant+)
		addCard: method(AddCardInput, KanbanCard),
		updateCard: method(UpdateCardInput, KanbanCard),
		moveCard: method(MoveCardInput, KanbanCard),
		deleteCard: method(obj({ cardId: CardId }), nul()),
		addComment: method(obj({ cardId: CardId, body: str({ min: 1, max: COMMENT_MAX }) }), KanbanComment),
		/** Assigns an existing session or spawns a plain new session, and optionally notifies it with card context. */
		delegateCard: method(DelegateCardInputV1, DelegateResult),
		/** Clears the card's assignee (does not archive or stop the session). */
		unassignCard: method(obj({ cardId: CardId }), KanbanCard),
		/** Sends a message to the session assigned to a card. */
		notifyAssignee: method(NotifyAssigneeInput, obj({ session: SessionId, commentId: opt(CommentId) })),

		// Column management methods (Editor+)
		addColumn: method(
			obj({
				name: str({ min: 1, max: COLUMN_NAME_MAX }),
				wipLimit: opt(union([int({ min: 1, max: CARDS_MAX }), nul()])),
			}),
			KanbanColumn,
		),
		updateColumn: method(
			obj({
				columnId: ColumnId,
				name: opt(str({ min: 1, max: COLUMN_NAME_MAX })),
				wipLimit: opt(union([int({ min: 1, max: CARDS_MAX }), nul()])),
			}),
			KanbanColumn,
		),
		reorderColumns: method(obj({ columnIds: arr(ColumnId, { min: 1, max: COLUMNS_MAX }) }), arr(KanbanColumn)),
		deleteColumn: method(obj({ columnId: ColumnId, moveCardsTo: opt(ColumnId) }), nul()),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: ["columns", "cards", "readBoard", "readCard", "listSessions", "assigneeStatus"],
			atLeast: viewer,
		},
		write: {
			label: messages.message("tickWrite"),
			gives: [
				"read",
				"addCard",
				"updateCard",
				"moveCard",
				"deleteCard",
				"addComment",
				"delegateCard",
				"unassignCard",
				"notifyAssignee",
			],
			atLeast: participant,
		},
		manage: {
			label: messages.message("tickManage"),
			gives: ["write", "addColumn", "updateColumn", "reorderColumns", "deleteColumn"],
			atLeast: editor,
		},
	},
	input: obj({
		columns: opt(arr(str({ min: 1, max: COLUMN_NAME_MAX }), { min: 1, max: COLUMNS_MAX })),
	}),
});

/** Version 2 of `BoardKind` (added optional `location` on `delegateCard`'s `spawn` target). */
export const BoardKindV2 = BoardKindV1.evolve((e) => e.args("delegateCard", DelegateCardInput));

/**
 * A Kanban board thing (`vikash.kanban.board`, v3): place-scoped content holding customizable columns,
 * ordered cards, card comments, optional Project Manager (PM) assignment, and agent-session delegation/steering methods.
 */
export const BoardKind = BoardKindV2.evolve((e) =>
	e
		.addState("pm", union([BoardPm, nul()]))
		.addMethod("setPm", SetPmInput, SetPmResult)
		.addMethod("stopAssignee", obj({ cardId: CardId }), StopAssigneeResult)
		.changeTick("read", {
			gives: ["columns", "cards", "pm", "readBoard", "readCard", "listSessions", "assigneeStatus"],
		})
		.changeTick("write", {
			gives: [
				"read",
				"addCard",
				"updateCard",
				"moveCard",
				"deleteCard",
				"addComment",
				"delegateCard",
				"unassignCard",
				"notifyAssignee",
				"stopAssignee",
			],
		})
		.changeTick("manage", {
			gives: ["write", "setPm", "addColumn", "updateColumn", "reorderColumns", "deleteColumn"],
		}),
);

/** A Kanban board's typed thing id. */
export type BoardId = IdOf<typeof BoardKind>;
export const BoardId = str<BoardId>();

/** Summary of one board managed by a PM session (used by `PmAssignments` for `<kanban_pm>` prompt injection). */
export const PmBoardInfo = obj({
	board: BoardId,
	name: str(),
	workspace: WorkspaceId,
	paused: bool(),
});
export type PmBoardInfo = Static<typeof PmBoardInfo>;

/**
 * Live list of boards a session is currently assigned as Project Manager for.
 * Served on the server and read by each session's worker (admitted only to that session's own agent or server).
 */
export const PmAssignments = kanbanPlugin.remote("pm-assignments", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {
		boards: arr(PmBoardInfo),
	},
	methods: {},
});

/** Selection of all Kanban boards under a workspace (used by the Kanban App for owners). */
export const AllBoardsSelection = kanbanPlugin.selection("all-boards", {
	kinds: [BoardKind],
	depth: "everything",
	sort: [{ by: "touchedAt", dir: "desc" }],
});
