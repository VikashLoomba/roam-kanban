// The Kanban store on the server (`KanbanStore`): columns, cards, and comments keyed by board id.
// Every mutation runs in a single transaction, changes only the fields specified, keeps positions contiguous,
// and returns the board's current summary so row facts stay in sync.
import {
	and,
	arr,
	bool,
	Caller,
	type Ctx,
	EpochMs,
	epochNow,
	eq,
	type FacetHost,
	int,
	invalid,
	json,
	nul,
	type PiRoamPrincipal,
	query,
	SessionId,
	str,
	type Tx,
	union,
	uuidv7,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	Assignee,
	BoardId,
	type BoardPm,
	type BoardSummary,
	CARDS_MAX,
	type CardId,
	COLUMNS_MAX,
	COMMENTS_PER_CARD_MAX,
	type ColumnId,
	type CommentId,
	DEFAULT_COLUMNS,
	type KanbanCard,
	type KanbanColumn,
	type KanbanComment,
	type PmBoardInfo,
	type Priority,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { type AssignedCardRef, KanbanStore, PmDocValue, SessionPmDocValue } from "./own.server.ts";
import { kanbanPlugin } from "./plugin.ts";

/** Unbounded brand column schemas (argument schemas enforce wire bounds). */
const ColumnIdCol = str<ColumnId>();
const CardIdCol = str<CardId>();
const CommentIdCol = str<CommentId>();

/** One row per column on a board. Index `by_position`: a board's columns in order. */
const Columns = kanbanPlugin.table("columns", {
	version: 1,
	columns: {
		board: BoardId,
		id: ColumnIdCol,
		name: str(),
		position: int(),
		/** 0 means no WIP limit (index/order columns are never optional; numeric 0 keeps storage flat). */
		wipLimit: int(),
	},
	key: ["board", "id"],
	indexes: { by_position: ["board", "position", "id"] },
});

/** One row per card on a board. Index `by_col_pos`: cards grouped by column in order. */
const Cards = kanbanPlugin.table("cards", {
	version: 1,
	columns: {
		board: BoardId,
		id: CardIdCol,
		columnId: ColumnIdCol,
		position: int(),
		title: str(),
		description: str(),
		priority: str<Priority>(),
		labels: json(arr(str()), { version: 1 }),
		blocked: bool(),
		blockedReason: str(),
		archived: bool(),
		assignee: json(union([Assignee, nul()]), { version: 1 }),
		reporterSession: json(union([SessionId, nul()]), { version: 1 }),
		createdBy: json(Caller, { version: 1 }),
		createdAt: EpochMs,
		updatedAt: EpochMs,
		commentCount: int(),
	},
	key: ["board", "id"],
	indexes: { by_col_pos: ["board", "columnId", "position", "id"] },
});

/** One row per comment on a card. Index `by_card_time`: a card's comments oldest first. */
const Comments = kanbanPlugin.table("comments", {
	version: 1,
	columns: {
		board: BoardId,
		cardId: CardIdCol,
		id: CommentIdCol,
		author: json(Caller, { version: 1 }),
		authorName: str(),
		body: str(),
		createdAt: EpochMs,
	},
	key: ["board", "cardId", "id"],
	indexes: { by_card_time: ["board", "cardId", "createdAt", "id"] },
});

/** Sessions spawned by Kanban whose A2A inbox was explicitly opened (so peers can keep messaging even if Private). */
const OpenedSessions = kanbanPlugin.table("opened-sessions", {
	version: 1,
	columns: {
		session: SessionId,
		at: EpochMs,
	},
	key: ["session"],
});

/** One row per board that has an assigned Project Manager (PM) session. */
const BoardPms = kanbanPlugin.table("board-pms", {
	version: 1,
	columns: {
		board: BoardId,
		session: SessionId,
		label: str(),
		boardName: str(),
		boardWorkspace: WorkspaceId,
		assignedAt: EpochMs,
		assignedBy: json(Caller, { version: 1 }),
		paused: bool(),
	},
	key: ["board"],
	indexes: { by_session: ["session", "board"] },
});

/** Reactive keyed document per board holding its current PM (`null` when unassigned). */
const BoardPmDocs = kanbanPlugin.document("board-pm-docs", {
	schema: PmDocValue,
	version: 1,
	keyed: true,
	persist: true,
	initial: () => ({ pm: null }),
	checkpointWhen: () => true,
});

/** Reactive keyed document per session holding all boards it manages as PM. */
const SessionPmDocs = kanbanPlugin.document("session-pm-docs", {
	schema: SessionPmDocValue,
	version: 1,
	keyed: true,
	persist: true,
	initial: () => ({ boards: [] }),
	checkpointWhen: () => true,
});

const columnsOf = (board: BoardId) =>
	query(Columns)
		.where((r) => eq(r.board, board))
		.orderBy((r) => r.position, "asc");

const pmsOfSession = (session: SessionId) =>
	query(BoardPms)
		.where((r) => eq(r.session, session))
		.orderBy((r) => r.board, "asc");

const cardsOf = (board: BoardId) =>
	query(Cards)
		.where((r) => eq(r.board, board))
		.orderBy((r) => r.columnId, "asc")
		.orderBy((r) => r.position, "asc");

const cardsInColumn = (board: BoardId, columnId: ColumnId) =>
	query(Cards)
		.where((r) => and(eq(r.board, board), eq(r.columnId, columnId)))
		.orderBy((r) => r.position, "asc");

const commentsOfCard = (board: BoardId, cardId: CardId) =>
	query(Comments)
		.where((r) => and(eq(r.board, board), eq(r.cardId, cardId)))
		.orderBy((r) => r.createdAt, "asc");

function toColumn(row: { id: ColumnId; name: string; position: number; wipLimit: number }): KanbanColumn {
	return {
		id: row.id,
		name: row.name,
		position: row.position,
		wipLimit: row.wipLimit > 0 ? row.wipLimit : null,
	};
}

function toCard(row: {
	id: CardId;
	columnId: ColumnId;
	position: number;
	title: string;
	description: string;
	priority: Priority;
	labels: string[];
	blocked: boolean;
	blockedReason: string;
	archived: boolean;
	assignee: Assignee | null;
	reporterSession: SessionId | null;
	createdBy: Caller;
	createdAt: EpochMs;
	updatedAt: EpochMs;
	commentCount: number;
}): KanbanCard {
	return {
		id: row.id,
		columnId: row.columnId,
		position: row.position,
		title: row.title,
		description: row.description,
		priority: row.priority,
		labels: row.labels,
		blocked: row.blocked,
		blockedReason: row.blockedReason,
		archived: row.archived,
		assignee: row.assignee,
		reporterSession: row.reporterSession,
		createdBy: row.createdBy,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		commentCount: row.commentCount,
	};
}

function toComment(row: {
	id: CommentId;
	cardId: CardId;
	author: Caller;
	authorName: string;
	body: string;
	createdAt: EpochMs;
}): KanbanComment {
	return {
		id: row.id,
		cardId: row.cardId,
		author: row.author,
		authorName: row.authorName,
		body: row.body,
		createdAt: row.createdAt,
	};
}

/** Deduplicates, trims, and filters empty labels. */
function cleanLabels(labels: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of labels) {
		const trimmed = raw.trim();
		if (trimmed.length === 0 || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

function toBoardPm(row: {
	session: SessionId;
	label: string;
	assignedAt: EpochMs;
	assignedBy: Caller;
	paused: boolean;
}): BoardPm {
	return {
		session: row.session,
		label: row.label,
		assignedAt: row.assignedAt,
		assignedBy: row.assignedBy,
		paused: row.paused,
	};
}

function toPmBoardInfo(row: {
	board: BoardId;
	boardName: string;
	boardWorkspace: WorkspaceId;
	paused: boolean;
}): PmBoardInfo {
	return {
		board: row.board,
		name: row.boardName,
		workspace: row.boardWorkspace,
		paused: row.paused,
	};
}

/** Serves `KanbanStore` on `host`. */
export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(KanbanStore, (_params, self) => {
		const columns = self.table(Columns);
		const cards = self.table(Cards);
		const comments = self.table(Comments);
		const openedSessions = self.table(OpenedSessions);
		const boardPms = self.table(BoardPms);
		const pmOfBoard = self.document(BoardPmDocs);
		const pmBoardsOfSession = self.document(SessionPmDocs);

		const syncSessionPmDoc = async (session: SessionId, ctx: Ctx<PiRoamPrincipal>) => {
			const rows = await self.tx(
				async (tx) => (await tx.page(boardPms, pmsOfSession(session), 500)).items.map(toPmBoardInfo),
				ctx,
			);
			if (rows.length === 0) {
				await pmBoardsOfSession.retire(session, ctx);
			} else {
				await pmBoardsOfSession.change(
					session,
					(draft) => {
						draft.boards = rows;
					},
					ctx,
				);
			}
		};

		const allColumns = async (tx: Tx, board: BoardId) =>
			(await tx.page(columns, columnsOf(board), COLUMNS_MAX + 5)).items;

		const allCards = async (tx: Tx, board: BoardId) => (await tx.page(cards, cardsOf(board), CARDS_MAX + 5)).items;

		const columnCards = async (tx: Tx, board: BoardId, columnId: ColumnId) =>
			(await tx.page(cards, cardsInColumn(board, columnId), CARDS_MAX + 5)).items;

		/** Ensures a board has at least one column (idempotent fallback for boards created before init or migrated). */
		const ensureColumns = async (tx: Tx, board: BoardId, names?: readonly string[]) => {
			const existing = await allColumns(tx, board);
			if (existing.length > 0) return existing;
			const seed = (names && names.length > 0 ? names : DEFAULT_COLUMNS)
				.map((n) => n.trim())
				.filter((n) => n.length > 0)
				.slice(0, COLUMNS_MAX);
			const chosen = seed.length > 0 ? seed : DEFAULT_COLUMNS;
			const created = chosen.map((name, position) => {
				const row = {
					board,
					id: uuidv7() as ColumnId,
					name,
					position,
					wipLimit: 0,
				};
				tx.put(columns, row);
				return row;
			});
			return created;
		};

		const computeSummary = async (tx: Tx, board: BoardId): Promise<BoardSummary> => {
			const cols = await allColumns(tx, board);
			const list = await allCards(tx, board);
			let activeCards = 0;
			let assigned = 0;
			let blocked = 0;
			for (const c of list) {
				if (c.archived) continue;
				activeCards++;
				if (c.assignee !== null) assigned++;
				if (c.blocked) blocked++;
			}
			return { cards: activeCards, assigned, blocked, columns: cols.length };
		};

		const reindexColumn = (tx: Tx, board: BoardId, ordered: readonly { id: CardId; position: number }[]) => {
			for (let i = 0; i < ordered.length; i++) {
				const row = ordered[i]!;
				if (row.position !== i) {
					tx.update(cards, { board, id: row.id }, { position: i });
				}
			}
		};

		return {
			columns: self.queries(
				columns,
				{
					map: toColumn,
					reads: ["id", "name", "position", "wipLimit"],
				},
				{
					// Index `by_position`: board fixed, columns in display order.
					ofBoard: ({ board }: { board: BoardId }) => columnsOf(board),
				},
			),
			cards: self.queries(
				cards,
				{
					map: toCard,
					reads: [
						"id",
						"columnId",
						"position",
						"title",
						"description",
						"priority",
						"labels",
						"blocked",
						"blockedReason",
						"archived",
						"assignee",
						"reporterSession",
						"createdBy",
						"createdAt",
						"updatedAt",
						"commentCount",
					],
				},
				{
					// Index `by_col_pos`: board fixed, ordered by column then position.
					ofBoard: ({ board }: { board: BoardId }) => cardsOf(board),
				},
			),
			pmOfBoard,
			pmBoardsOfSession,

			initBoard: ({ board, columns: names }, ctx) =>
				self.tx(async (tx) => {
					await ensureColumns(tx, board, names);
					return computeSummary(tx, board);
				}, ctx),

			readBoard: ({ board, includeArchived }, ctx) =>
				self.tx(async (tx) => {
					const cols = await allColumns(tx, board);
					const list = await allCards(tx, board);
					const filtered = includeArchived ? list : list.filter((c) => !c.archived);
					return { columns: cols.map(toColumn), cards: filtered.map(toCard) };
				}, ctx),

			readCard: ({ board, cardId }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(cards, { board, id: cardId });
					if (row === undefined) throw cardNotFound(cardId);
					const commentRows = (await tx.page(comments, commentsOfCard(board, cardId), COMMENTS_PER_CARD_MAX + 5))
						.items;
					return { card: toCard(row), comments: commentRows.map(toComment) };
				}, ctx),

			addCard: ({ board, input, author, assigneeLabel }, ctx) =>
				self.tx(async (tx) => {
					const cols = await ensureColumns(tx, board);
					const existing = await allCards(tx, board);
					if (existing.length >= CARDS_MAX) {
						throw invalid("args", `kanban: board has reached the ${CARDS_MAX} card limit`, {
							message: messages.message("errBoardFull"),
						});
					}
					const targetCol = input.columnId ?? cols[0]!.id;
					if (!cols.some((c) => c.id === targetCol)) throw columnNotFound(targetCol);
					const title = input.title.trim();
					if (title.length === 0) {
						throw invalid("args", "kanban: card title cannot be empty", {
							message: messages.message("errInvalidArgs"),
						});
					}
					const inCol = await columnCards(tx, board, targetCol);
					const now = epochNow();
					const id = uuidv7() as CardId;
					const assignee: Assignee | null =
						input.assigneeSession !== undefined
							? {
									session: input.assigneeSession,
									label: assigneeLabel ?? "",
									assignedAt: now,
									assignedBy: author,
									lastNotifiedAt: null,
								}
							: null;
					const reporterSession = input.reporterSession ?? (author.kind === "agent" ? author.session : null);
					const row = {
						board,
						id,
						columnId: targetCol,
						position: inCol.length,
						title,
						description: input.description ?? "",
						priority: input.priority ?? ("normal" as const),
						labels: input.labels ? cleanLabels(input.labels) : [],
						blocked: input.blocked ?? false,
						blockedReason: (input.blockedReason ?? "").trim(),
						archived: false,
						assignee,
						reporterSession,
						createdBy: author,
						createdAt: now,
						updatedAt: now,
						commentCount: 0,
					};
					tx.put(cards, row);
					const summary = await computeSummary(tx, board);
					return { card: toCard(row), summary };
				}, ctx),

			updateCard: ({ board, input }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(cards, { board, id: input.cardId });
					if (row === undefined) throw cardNotFound(input.cardId);
					const title = input.title !== undefined ? input.title.trim() : row.title;
					if (title.length === 0) {
						throw invalid("args", "kanban: card title cannot be empty", {
							message: messages.message("errInvalidArgs"),
						});
					}
					const blocked = input.blocked ?? row.blocked;
					const blockedReason =
						input.blockedReason !== undefined ? input.blockedReason.trim() : blocked ? row.blockedReason : "";
					const patch = {
						title,
						description: input.description ?? row.description,
						priority: input.priority ?? row.priority,
						labels: input.labels !== undefined ? cleanLabels(input.labels) : row.labels,
						blocked,
						blockedReason,
						archived: input.archived ?? row.archived,
						reporterSession: input.reporterSession !== undefined ? input.reporterSession : row.reporterSession,
						updatedAt: epochNow(),
					};
					tx.update(cards, { board, id: input.cardId }, patch);
					const updated = { ...row, ...patch };
					const summary = await computeSummary(tx, board);
					return {
						card: toCard(updated),
						summary,
						previousBlocked: row.blocked,
						previousBlockedReason: row.blockedReason,
					};
				}, ctx),

			moveCard: ({ board, input }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(cards, { board, id: input.cardId });
					if (row === undefined) throw cardNotFound(input.cardId);
					const targetCol = await tx.get(columns, { board, id: input.columnId });
					if (targetCol === undefined) throw columnNotFound(input.columnId);

					const previousColumnId = row.columnId;
					const now = epochNow();
					if (row.columnId === input.columnId) {
						const siblings = (await columnCards(tx, board, row.columnId)).filter((c) => c.id !== row.id);
						const idx = Math.max(0, Math.min(input.position ?? siblings.length, siblings.length));
						siblings.splice(idx, 0, row);
						for (let i = 0; i < siblings.length; i++) {
							const item = siblings[i]!;
							if (item.id === row.id) {
								tx.update(cards, { board, id: item.id }, { position: i, updatedAt: now });
							} else if (item.position !== i) {
								tx.update(cards, { board, id: item.id }, { position: i });
							}
						}
						const summary = await computeSummary(tx, board);
						return { card: toCard({ ...row, position: idx, updatedAt: now }), summary, previousColumnId };
					}

					const sourceSiblings = (await columnCards(tx, board, row.columnId)).filter((c) => c.id !== row.id);
					const destSiblings = await columnCards(tx, board, input.columnId);
					const idx = Math.max(0, Math.min(input.position ?? destSiblings.length, destSiblings.length));

					reindexColumn(tx, board, sourceSiblings);

					const nextDest = [...destSiblings];
					nextDest.splice(idx, 0, { ...row, columnId: input.columnId, position: idx });
					for (let i = 0; i < nextDest.length; i++) {
						const item = nextDest[i]!;
						if (item.id === row.id) {
							tx.update(
								cards,
								{ board, id: item.id },
								{ columnId: input.columnId, position: i, updatedAt: now },
							);
						} else if (item.position !== i) {
							tx.update(cards, { board, id: item.id }, { position: i });
						}
					}
					const summary = await computeSummary(tx, board);
					return {
						card: toCard({ ...row, columnId: input.columnId, position: idx, updatedAt: now }),
						summary,
						previousColumnId,
					};
				}, ctx),

			setAssignee: ({ board, cardId, assignee, moveToColumnId }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(cards, { board, id: cardId });
					if (row === undefined) throw cardNotFound(cardId);
					const now = epochNow();
					let nextColumnId = row.columnId;
					let nextPos = row.position;

					if (moveToColumnId !== undefined && moveToColumnId !== row.columnId) {
						const targetCol = await tx.get(columns, { board, id: moveToColumnId });
						if (targetCol === undefined) throw columnNotFound(moveToColumnId);
						const sourceSiblings = (await columnCards(tx, board, row.columnId)).filter((c) => c.id !== row.id);
						const destSiblings = await columnCards(tx, board, moveToColumnId);
						reindexColumn(tx, board, sourceSiblings);
						nextColumnId = moveToColumnId;
						nextPos = destSiblings.length;
					}

					tx.update(
						cards,
						{ board, id: cardId },
						{
							assignee,
							columnId: nextColumnId,
							position: nextPos,
							updatedAt: now,
						},
					);
					const updated = { ...row, assignee, columnId: nextColumnId, position: nextPos, updatedAt: now };
					const summary = await computeSummary(tx, board);
					return { card: toCard(updated), summary };
				}, ctx),

			touchNotified: ({ board, cardId, session, at }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(cards, { board, id: cardId });
					if (row === undefined || row.assignee === null || row.assignee.session !== session) return null;
					const assignee: Assignee = { ...row.assignee, lastNotifiedAt: at };
					tx.update(cards, { board, id: cardId }, { assignee, updatedAt: at });
					return toCard({ ...row, assignee, updatedAt: at });
				}, ctx),

			deleteCard: ({ board, cardId }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(cards, { board, id: cardId });
					if (row === undefined) throw cardNotFound(cardId);
					const siblings = (await columnCards(tx, board, row.columnId)).filter((c) => c.id !== row.id);
					const existingComments = (
						await tx.page(comments, commentsOfCard(board, cardId), COMMENTS_PER_CARD_MAX + 5)
					).items;
					for (const comment of existingComments) {
						tx.delete(comments, { board, cardId, id: comment.id });
					}
					tx.delete(cards, { board, id: cardId });
					reindexColumn(tx, board, siblings);
					return computeSummary(tx, board);
				}, ctx),

			addComment: ({ board, cardId, author, authorName, body }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(cards, { board, id: cardId });
					if (row === undefined) throw cardNotFound(cardId);
					const trimmed = body.trim();
					if (trimmed.length === 0) {
						throw invalid("args", "kanban: comment cannot be empty", {
							message: messages.message("errInvalidArgs"),
						});
					}
					if (row.commentCount >= COMMENTS_PER_CARD_MAX) {
						throw invalid("args", `kanban: card has reached the ${COMMENTS_PER_CARD_MAX} comment limit`, {
							message: messages.message("errCommentsFull"),
						});
					}
					const now = epochNow();
					const id = uuidv7() as CommentId;
					const commentRow = {
						board,
						cardId,
						id,
						author,
						authorName,
						body: trimmed,
						createdAt: now,
					};
					tx.put(comments, commentRow);
					tx.update(cards, { board, id: cardId }, { commentCount: row.commentCount + 1, updatedAt: now });
					return toComment(commentRow);
				}, ctx),

			addColumn: ({ board, name, wipLimit }, ctx) =>
				self.tx(async (tx) => {
					const cols = await allColumns(tx, board);
					if (cols.length >= COLUMNS_MAX) {
						throw invalid("args", `kanban: board has reached the ${COLUMNS_MAX} column limit`, {
							message: messages.message("errColumnsFull"),
						});
					}
					const trimmed = name.trim();
					if (trimmed.length === 0) {
						throw invalid("args", "kanban: column name cannot be empty", {
							message: messages.message("errInvalidArgs"),
						});
					}
					const id = uuidv7() as ColumnId;
					const row = {
						board,
						id,
						name: trimmed,
						position: cols.length,
						wipLimit: wipLimit !== undefined && wipLimit !== null ? wipLimit : 0,
					};
					tx.put(columns, row);
					const summary = await computeSummary(tx, board);
					return { column: toColumn(row), summary };
				}, ctx),

			updateColumn: ({ board, columnId, name, wipLimit }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(columns, { board, id: columnId });
					if (row === undefined) throw columnNotFound(columnId);
					const nextName = name !== undefined ? name.trim() : row.name;
					if (nextName.length === 0) {
						throw invalid("args", "kanban: column name cannot be empty", {
							message: messages.message("errInvalidArgs"),
						});
					}
					const nextWip = wipLimit === undefined ? row.wipLimit : wipLimit === null ? 0 : wipLimit;
					tx.update(columns, { board, id: columnId }, { name: nextName, wipLimit: nextWip });
					return toColumn({ ...row, name: nextName, wipLimit: nextWip });
				}, ctx),

			reorderColumns: ({ board, columnIds }, ctx) =>
				self.tx(async (tx) => {
					const cols = await allColumns(tx, board);
					const byId = new Map(cols.map((c) => [c.id, c]));
					const seen = new Set<ColumnId>();
					const ordered: typeof cols = [];
					for (const id of columnIds) {
						if (seen.has(id)) continue;
						const found = byId.get(id);
						if (found === undefined) throw columnNotFound(id);
						seen.add(id);
						ordered.push(found);
					}
					// Keep any columns omitted by the caller at the end in their previous order.
					for (const col of cols) {
						if (!seen.has(col.id)) ordered.push(col);
					}
					const result: KanbanColumn[] = [];
					for (let i = 0; i < ordered.length; i++) {
						const col = ordered[i]!;
						if (col.position !== i) tx.update(columns, { board, id: col.id }, { position: i });
						result.push(toColumn({ ...col, position: i }));
					}
					return result;
				}, ctx),

			deleteColumn: ({ board, columnId, moveCardsTo }, ctx) =>
				self.tx(async (tx) => {
					const cols = await allColumns(tx, board);
					const target = cols.find((c) => c.id === columnId);
					if (target === undefined) throw columnNotFound(columnId);
					if (cols.length <= 1) {
						throw invalid("args", "kanban: a board must have at least one column", {
							message: messages.message("errColumnLast"),
						});
					}
					const cardsIn = await columnCards(tx, board, columnId);
					if (cardsIn.length > 0) {
						if (moveCardsTo === undefined || moveCardsTo === columnId) {
							throw invalid(
								"args",
								"kanban: specify another column in moveCardsTo before removing a non-empty column",
								{
									message: messages.message("errColumnHasCards"),
								},
							);
						}
						if (!cols.some((c) => c.id === moveCardsTo)) throw columnNotFound(moveCardsTo);
						const destCards = await columnCards(tx, board, moveCardsTo);
						let pos = destCards.length;
						const now = epochNow();
						for (const card of cardsIn) {
							tx.update(
								cards,
								{ board, id: card.id },
								{ columnId: moveCardsTo, position: pos++, updatedAt: now },
							);
						}
					}
					tx.delete(columns, { board, id: columnId });
					const remaining = cols.filter((c) => c.id !== columnId);
					for (let i = 0; i < remaining.length; i++) {
						const col = remaining[i]!;
						if (col.position !== i) tx.update(columns, { board, id: col.id }, { position: i });
					}
					return computeSummary(tx, board);
				}, ctx),

			summaryOf: ({ board }, ctx) => self.tx((tx) => computeSummary(tx, board), ctx),

			dropBoard: async ({ board }, ctx) => {
				const prevSession = await self.tx(async (tx) => {
					const prev = await tx.get(boardPms, { board });
					tx.deleteWhere(comments, (r) => eq(r.board, board));
					tx.deleteWhere(cards, (r) => eq(r.board, board));
					tx.deleteWhere(columns, (r) => eq(r.board, board));
					tx.delete(boardPms, { board });
					return prev?.session;
				}, ctx);
				await pmOfBoard.retire(board, ctx);
				if (prevSession !== undefined) await syncSessionPmDoc(prevSession, ctx);
				return null;
			},

			readPm: ({ board }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(boardPms, { board });
					return row === undefined ? null : toBoardPm(row);
				}, ctx),

			setPm: async ({ board, boardName, boardWorkspace, pm }, ctx) => {
				const prevSession = await self.tx(async (tx) => {
					const prev = await tx.get(boardPms, { board });
					tx.put(boardPms, {
						board,
						boardName,
						boardWorkspace,
						session: pm.session,
						label: pm.label,
						assignedAt: pm.assignedAt,
						assignedBy: pm.assignedBy,
						paused: pm.paused,
					});
					return prev?.session;
				}, ctx);
				await pmOfBoard.change(
					board,
					(draft) => {
						draft.pm = pm;
					},
					ctx,
				);
				await syncSessionPmDoc(pm.session, ctx);
				if (prevSession !== undefined && prevSession !== pm.session) {
					await syncSessionPmDoc(prevSession, ctx);
				}
				return pm;
			},

			clearPm: async ({ board }, ctx) => {
				const prevSession = await self.tx(async (tx) => {
					const prev = await tx.get(boardPms, { board });
					tx.delete(boardPms, { board });
					return prev?.session;
				}, ctx);
				await pmOfBoard.retire(board, ctx);
				if (prevSession !== undefined) await syncSessionPmDoc(prevSession, ctx);
				return null;
			},

			activePmCardsByAssignee: ({ session }, ctx) =>
				self.tx(async (tx) => {
					const matched: AssignedCardRef[] = [];
					const allPms = (await tx.page(boardPms, query(BoardPms), 500)).items;
					for (const pmRow of allPms) {
						if (pmRow.paused || pmRow.session === session) continue;
						const boardCards = await allCards(tx, pmRow.board);
						for (const card of boardCards) {
							if (!card.archived && card.assignee !== null && card.assignee.session === session) {
								matched.push({ board: pmRow.board, cardId: card.id });
							}
						}
					}
					return matched;
				}, ctx),

			markInboxOpen: ({ session }, ctx) =>
				self.tx(async (tx) => {
					tx.put(openedSessions, { session, at: epochNow() });
					return null;
				}, ctx),

			isInboxOpen: ({ session }, ctx) =>
				self.tx(async (tx) => (await tx.get(openedSessions, { session })) !== undefined, ctx),

			forgetSession: async ({ session }, ctx) => {
				const affectedBoards = await self.tx(async (tx) => {
					const rows = (await tx.page(boardPms, pmsOfSession(session), 500)).items;
					tx.delete(openedSessions, { session });
					tx.deleteWhere(boardPms, (r) => eq(r.session, session));
					return rows.map((r) => r.board);
				}, ctx);
				for (const board of affectedBoards) {
					await pmOfBoard.retire(board, ctx);
				}
				await pmBoardsOfSession.retire(session, ctx);
				return null;
			},
		};
	});
}

function columnNotFound(columnId: ColumnId) {
	return invalid("args", `kanban: column ${columnId} not found`, {
		message: messages.message("errColumnNotFound"),
	});
}

function cardNotFound(cardId: CardId) {
	return invalid("args", `kanban: card ${cardId} not found`, {
		message: messages.message("errCardNotFound"),
	});
}
