// The Kanban store's local contract (`KanbanStore`) and server-only helpers shared within server modules.
import {
	arr,
	bool,
	Caller,
	EpochMs,
	int,
	method,
	nul,
	obj,
	opt,
	queries,
	SessionId,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import {
	AddCardInput,
	Assignee,
	BoardId,
	BoardSummarySchema,
	CardId,
	ColumnId,
	KanbanCard,
	KanbanColumn,
	KanbanComment,
	MoveCardInput,
	UpdateCardInput,
} from "./contract.ts";
import { kanbanPlugin } from "./plugin.ts";

/** Local server store holding columns, cards, and comments for all Kanban boards. */
export const KanbanStore = kanbanPlugin.local("store", {
	version: 1,
	params: {},
	members: {
		columns: queries(KanbanColumn, {
			ofBoard: obj({ board: BoardId }),
		}),
		cards: queries(KanbanCard, {
			ofBoard: obj({ board: BoardId }),
		}),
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
			obj({ card: KanbanCard, summary: BoardSummarySchema }),
		),
		moveCard: method(
			obj({ board: BoardId, input: MoveCardInput }),
			obj({ card: KanbanCard, summary: BoardSummarySchema }),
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
	},
});
