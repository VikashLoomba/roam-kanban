// The Kanban store's local contract (`KanbanStore`) and server-only helpers shared within server modules.
import {
	arr,
	bool,
	Caller,
	EpochMs,
	int,
	keyed,
	method,
	nul,
	obj,
	opt,
	queries,
	SessionId,
	type Static,
	str,
	union,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	AddCardInput,
	Assignee,
	BoardId,
	BoardPm,
	BoardSummarySchema,
	CardId,
	ColumnId,
	KanbanCard,
	KanbanColumn,
	KanbanComment,
	MoveCardInput,
	PmBoardInfo,
	PmUpdateEvent,
	UpdateCardInput,
} from "./contract.ts";
import { kanbanPlugin } from "./plugin.ts";

/** Keyed document value for a single board's PM (read reactively by `BoardKind.pm`). */
export const PmDocValue = obj({
	pm: union([BoardPm, nul()]),
});

/** Keyed document value for all boards a session is PM of (read reactively by `PmAssignments.boards`). */
export const SessionPmDocValue = obj({
	boards: arr(PmBoardInfo),
});

/** Lightweight reference to an active card assigned to a given session (used by the run-failed watcher). */
export const AssignedCardRef = obj({
	board: BoardId,
	cardId: CardId,
});
export type AssignedCardRef = Static<typeof AssignedCardRef>;

/** Local server store holding columns, cards, comments, board PM assignments, and Kanban-opened session inboxes. */
export const KanbanStore = kanbanPlugin.local("store", {
	version: 3,
	params: {},
	members: {
		columns: queries(KanbanColumn, {
			ofBoard: obj({ board: BoardId }),
		}),
		cards: queries(KanbanCard, {
			ofBoard: obj({ board: BoardId }),
		}),
		pmOfBoard: keyed(PmDocValue),
		pmBoardsOfSession: keyed(SessionPmDocValue),
		initBoard: method(obj({ board: BoardId, columns: opt(arr(str())) }), BoardSummarySchema),
		readBoard: method(
			obj({ board: BoardId, includeArchived: opt(bool()) }),
			obj({ columns: arr(KanbanColumn), cards: arr(KanbanCard) }),
		),
		readCard: method(
			obj({ board: BoardId, cardId: CardId }),
			obj({ card: KanbanCard, comments: arr(KanbanComment) }),
		),
		addCard: method(
			obj({
				board: BoardId,
				input: AddCardInput,
				author: Caller,
				assigneeLabel: opt(str()),
			}),
			obj({ card: KanbanCard, summary: BoardSummarySchema }),
		),
		updateCard: method(
			obj({ board: BoardId, input: UpdateCardInput }),
			obj({
				card: KanbanCard,
				summary: BoardSummarySchema,
				previousBlocked: bool(),
				previousBlockedReason: str(),
			}),
		),
		moveCard: method(
			obj({ board: BoardId, input: MoveCardInput }),
			obj({
				card: KanbanCard,
				summary: BoardSummarySchema,
				previousColumnId: ColumnId,
			}),
		),
		setAssignee: method(
			obj({
				board: BoardId,
				cardId: CardId,
				assignee: union([Assignee, nul()]),
				moveToColumnId: opt(ColumnId),
			}),
			obj({ card: KanbanCard, summary: BoardSummarySchema }),
		),
		touchNotified: method(
			obj({ board: BoardId, cardId: CardId, session: SessionId, at: EpochMs }),
			union([KanbanCard, nul()]),
		),
		deleteCard: method(obj({ board: BoardId, cardId: CardId }), BoardSummarySchema),
		addComment: method(
			obj({
				board: BoardId,
				cardId: CardId,
				author: Caller,
				authorName: str(),
				body: str(),
			}),
			KanbanComment,
		),
		addColumn: method(
			obj({ board: BoardId, name: str(), wipLimit: opt(union([int(), nul()])) }),
			obj({ column: KanbanColumn, summary: BoardSummarySchema }),
		),
		updateColumn: method(
			obj({ board: BoardId, columnId: ColumnId, name: opt(str()), wipLimit: opt(union([int(), nul()])) }),
			KanbanColumn,
		),
		reorderColumns: method(obj({ board: BoardId, columnIds: arr(ColumnId) }), arr(KanbanColumn)),
		deleteColumn: method(obj({ board: BoardId, columnId: ColumnId, moveCardsTo: opt(ColumnId) }), BoardSummarySchema),
		summaryOf: method(obj({ board: BoardId }), BoardSummarySchema),
		dropBoard: method(obj({ board: BoardId }), nul()),
		/** Reads the current PM of `board`, or `null` if unassigned. */
		readPm: method(obj({ board: BoardId }), union([BoardPm, nul()])),
		/** Sets or updates the PM of `board`. */
		setPm: method(
			obj({
				board: BoardId,
				boardName: str(),
				boardWorkspace: WorkspaceId,
				pm: BoardPm,
			}),
			BoardPm,
		),
		/** Removes the PM assignment from `board`. */
		clearPm: method(obj({ board: BoardId }), nul()),
		/** Returns active (non-archived) cards currently assigned to `session` across all boards that have an unpaused PM. */
		activePmCardsByAssignee: method(obj({ session: SessionId }), arr(AssignedCardRef)),
		/** Marks a session spawned by Kanban as having an explicitly opened inbox for A2A / Kanban messaging. */
		markInboxOpen: method(obj({ session: SessionId }), nul()),
		/** Returns whether Kanban explicitly opened `session`'s inbox. */
		isInboxOpen: method(obj({ session: SessionId }), bool()),
		/** Cleans up Kanban's per-session metadata (inbox record & PM assignments) when a session is permanently removed. */
		forgetSession: method(obj({ session: SessionId }), nul()),
	},
});

/** Local server service that coalesces and delivers board-activity / failure notifications to board PM sessions. */
export const PmNotifier = kanbanPlugin.local("pm-notifier", {
	version: 1,
	params: {},
	members: {
		enqueue: method(
			obj({
				board: BoardId,
				workspace: opt(WorkspaceId),
				cardId: CardId,
				actorSession: SessionId,
				event: PmUpdateEvent,
			}),
			nul(),
		),
	},
});
