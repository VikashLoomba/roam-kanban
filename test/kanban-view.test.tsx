// Page tests (`*.test.tsx`) on page stand-ins (`/v1/testing/page`) for the Kanban Board view and Kanban App:
// verifies rendering columns/cards, quick-add, creating & editing cards, moving cards, filtering,
// delegation UI (existing & spawn), commenting, read-only vs write vs manage permissions, and the Kanban App shell.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, type EpochMs, ordered, type SessionId } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
	type PageStandIns,
	pageStandIns,
	type StandInList,
	standIn,
	standInRows,
} from "@earendil-works/pi-roam/v1/testing/page";
import { PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import {
	AllBoardsSelection,
	BoardKind,
	type BoardPm,
	BoardView,
	type CardId,
	type ColumnId,
	type CommentId,
	KanbanApp,
	KanbanCard,
	KanbanColumn,
	type KanbanComment,
	type SessionOption,
} from "../contract.ts";
import kanbanWeb from "../web.tsx";

const pi = ids.workspace("pi");
const board = ids.thing("b1", BoardKind);
const workerSession = ids.workspace("sess-worker") as SessionId;

const colTodo = "col-todo" as ColumnId;
const colDoing = "col-doing" as ColumnId;
const colDone = "col-done" as ColumnId;

const NOW = 1_700_000_000_000 as EpochMs;
const AUTHOR = { kind: "person" as const, person: ids.person("anna") };

const ColumnsOrder = ordered(KanbanColumn, {
	key: ["id"],
	order: ["position", "id"],
});

const CardsOrder = ordered(KanbanCard, {
	key: ["id"],
	order: ["columnId", "position", "id"],
});

function Page() {
	return <PageView current page={usePageView()} />;
}

function makeSeedColumns(): KanbanColumn[] {
	return [
		{ id: colTodo, name: "Todo", position: 0, wipLimit: null },
		{ id: colDoing, name: "In Progress", position: 1, wipLimit: 2 },
		{ id: colDone, name: "Done", position: 2, wipLimit: null },
	];
}

function makeSeedCards(): KanbanCard[] {
	return [
		{
			id: "card-1" as CardId,
			columnId: colTodo,
			position: 0,
			title: "Draft RFC",
			description: "Outline plugin design",
			priority: "high",
			labels: ["design"],
			blocked: false,
			blockedReason: "",
			archived: false,
			assignee: null,
			reporterSession: null,
			createdBy: AUTHOR,
			createdAt: NOW,
			updatedAt: NOW,
			commentCount: 0,
		},
		{
			id: "card-2" as CardId,
			columnId: colDoing,
			position: 0,
			title: "Fix auth bug",
			description: "Token refresh race",
			priority: "urgent",
			labels: ["backend"],
			blocked: true,
			blockedReason: "Waiting on logs",
			archived: false,
			assignee: {
				session: workerSession,
				label: "Backend Agent",
				assignedAt: NOW,
				assignedBy: AUTHOR,
				lastNotifiedAt: NOW,
			},
			reporterSession: null,
			createdBy: AUTHOR,
			createdAt: NOW,
			updatedAt: NOW,
			commentCount: 1,
		},
	];
}

function makeBoardStandIn(args: {
	readonly columnsSource: StandInList<typeof KanbanColumn>;
	readonly cardsSource: StandInList<typeof KanbanCard>;
	readonly commentsByCard: Map<CardId, KanbanComment[]>;
	readonly sessionsList: readonly SessionOption[];
	readonly delegatedCalls: unknown[];
	readonly notifiedCalls: unknown[];
	readonly stoppedCalls?: unknown[];
}) {
	const { columnsSource, cardsSource, commentsByCard, sessionsList, delegatedCalls, notifiedCalls, stoppedCalls } =
		args;
	return standIn(BoardKind, ({ self }) => {
		const pm = self.writable<BoardPm | null>(null);
		return {
			columns: () => columnsSource.list(self, "columns").value,
			cards: () => cardsSource.list(self, "cards").value,
			pm: () => self.derive([pm], ([v]) => v),
			readBoard: async () => ({
				columns: [...columnsSource.rows],
				cards: [...cardsSource.rows],
			}),
			readCard: async ({ cardId }) => {
				const found = cardsSource.rows.find((c) => c.id === cardId)!;
				return { card: found, comments: [...(commentsByCard.get(cardId) ?? [])] };
			},
			listSessions: async () => ({ sessions: [...sessionsList] }),
			assigneeStatus: async ({ cardId }) => {
				const found = cardsSource.rows.find((c) => c.id === cardId);
				if (!found?.assignee) return { kind: "unassigned" as const };
				return {
					kind: "live" as const,
					session: found.assignee.session,
					name: "Backend Agent",
					isPrivate: false,
					run: "busy" as const,
					canMessage: true,
				};
			},
			addCard: async (input) => {
				const colId = input.columnId ?? colTodo;
				const next: KanbanCard = {
					id: `card-${cardsSource.rows.length + 1}` as CardId,
					columnId: colId,
					position: cardsSource.rows.filter((c) => c.columnId === colId).length,
					title: input.title,
					description: input.description ?? "",
					priority: input.priority ?? "normal",
					labels: input.labels ?? [],
					blocked: input.blocked ?? false,
					blockedReason: input.blockedReason ?? "",
					archived: false,
					assignee: null,
					reporterSession: null,
					createdBy: AUTHOR,
					createdAt: NOW,
					updatedAt: NOW,
					commentCount: 0,
				};
				cardsSource.set([...cardsSource.rows, next]);
				return next;
			},
			updateCard: async (input) => {
				let updated!: KanbanCard;
				cardsSource.set(
					cardsSource.rows.map((c) => {
						if (c.id !== input.cardId) return c;
						updated = {
							...c,
							title: input.title ?? c.title,
							description: input.description ?? c.description,
							priority: input.priority ?? c.priority,
							labels: input.labels ?? c.labels,
							blocked: input.blocked ?? c.blocked,
							blockedReason: input.blockedReason ?? c.blockedReason,
							archived: input.archived ?? c.archived,
						};
						return updated;
					}),
				);
				return updated;
			},
			moveCard: async ({ cardId, columnId }) => {
				let moved!: KanbanCard;
				cardsSource.set(
					cardsSource.rows.map((c) => {
						if (c.id !== cardId) return c;
						moved = { ...c, columnId, position: 0 };
						return moved;
					}),
				);
				return moved;
			},
			deleteCard: async ({ cardId }) => {
				cardsSource.set(cardsSource.rows.filter((c) => c.id !== cardId));
				return null;
			},
			addComment: async ({ cardId, body }) => {
				const comment: KanbanComment = {
					id: `cm-${Date.now()}` as CommentId,
					cardId,
					author: AUTHOR,
					authorName: "Anna",
					body,
					createdAt: NOW,
				};
				commentsByCard.set(cardId, [...(commentsByCard.get(cardId) ?? []), comment]);
				cardsSource.set(
					cardsSource.rows.map((c) => (c.id === cardId ? { ...c, commentCount: c.commentCount + 1 } : c)),
				);
				return comment;
			},
			delegateCard: async (input) => {
				delegatedCalls.push(input);
				let updated!: KanbanCard;
				cardsSource.set(
					cardsSource.rows.map((c) => {
						if (c.id !== input.cardId) return c;
						updated = {
							...c,
							assignee: {
								session: workerSession,
								label: "Backend Agent",
								assignedAt: NOW,
								assignedBy: AUTHOR,
								lastNotifiedAt: NOW,
							},
						};
						return updated;
					}),
				);
				return {
					card: updated,
					session: workerSession,
					sessionName: "Backend Agent",
					spawned: false,
					notified: true,
				};
			},
			unassignCard: async ({ cardId }) => {
				let updated!: KanbanCard;
				cardsSource.set(
					cardsSource.rows.map((c) => {
						if (c.id !== cardId) return c;
						updated = { ...c, assignee: null };
						return updated;
					}),
				);
				return updated;
			},
			notifyAssignee: async (input) => {
				notifiedCalls.push(input);
				return { session: workerSession };
			},
			stopAssignee: async ({ cardId }) => {
				stoppedCalls?.push(cardId);
				return { session: workerSession, stopped: true };
			},
			setPm: async (input) => {
				if (input.target === undefined) {
					const cur = pm.value;
					if (cur === null) throw new Error("no PM");
					const next: BoardPm = { ...cur, paused: input.paused ?? cur.paused };
					pm.set(next);
					return { pm: next, spawned: false };
				}
				if (input.target.kind === "clear") {
					pm.set(null);
					return { pm: null, spawned: false };
				}
				const next: BoardPm = {
					session: input.target.kind === "existing" ? input.target.session : workerSession,
					label: input.target.kind === "spawn" ? (input.target.name ?? "Board PM") : "Backend Agent",
					assignedAt: NOW,
					assignedBy: AUTHOR,
					paused: input.paused ?? false,
				};
				pm.set(next);
				return { pm: next, spawned: input.target.kind === "spawn" };
			},
			addColumn: async ({ name, wipLimit }) => {
				const next: KanbanColumn = {
					id: `col-${columnsSource.rows.length + 1}` as ColumnId,
					name,
					position: columnsSource.rows.length,
					wipLimit: wipLimit ?? null,
				};
				columnsSource.set([...columnsSource.rows, next]);
				return next;
			},
			updateColumn: async ({ columnId, name, wipLimit }) => {
				let updated!: KanbanColumn;
				columnsSource.set(
					columnsSource.rows.map((c) => {
						if (c.id !== columnId) return c;
						updated = {
							...c,
							name: name ?? c.name,
							wipLimit: wipLimit === undefined ? c.wipLimit : wipLimit,
						};
						return updated;
					}),
				);
				return updated;
			},
			reorderColumns: async ({ columnIds }) => {
				const byId = new Map(columnsSource.rows.map((c) => [c.id, c]));
				const next = columnIds.map((id, i) => ({ ...byId.get(id)!, position: i }));
				columnsSource.set(next);
				return next;
			},
			deleteColumn: async ({ columnId }) => {
				columnsSource.set(columnsSource.rows.filter((c) => c.id !== columnId));
				return null;
			},
		};
	});
}

describe("Kanban Board view", () => {
	let page: PageStandIns;
	let delegatedCalls: unknown[];
	let notifiedCalls: unknown[];

	beforeEach(async () => {
		const columnsSource = standInRows("kanban-columns", ColumnsOrder, makeSeedColumns());
		const cardsSource = standInRows("kanban-cards", CardsOrder, makeSeedCards());
		const commentsByCard = new Map<CardId, KanbanComment[]>([
			[
				"card-2" as CardId,
				[
					{
						id: "c1" as CommentId,
						cardId: "card-2" as CardId,
						author: AUTHOR,
						authorName: "Anna",
						body: "Checked initial logs.",
						createdAt: NOW,
					},
				],
			],
		]);
		delegatedCalls = [];
		notifiedCalls = [];

		const sessionsList: SessionOption[] = [
			{
				session: workerSession,
				name: "Backend Agent",
				parent: pi,
				isPrivate: false,
				run: "busy",
				canMessage: true,
			},
		];

		page = await pageStandIns(
			{
				tree: {
					workspace: pi,
					kind: ids.kind("pi.things.pi"),
					name: "Global",
					things: [
						{
							thing: board,
							kind: BoardKind.name,
							name: "Product Roadmap",
							ticks: ["read", "write", "manage"],
						},
					],
					children: [
						{
							workspace: workerSession,
							kind: ids.kind("pi.sessions.session"),
							name: "Backend Agent",
						},
					],
				},
				serve: [
					columnsSource,
					cardsSource,
					makeBoardStandIn({
						columnsSource,
						cardsSource,
						commentsByCard,
						sessionsList,
						delegatedCalls,
						notifiedCalls,
					}),
				],
				builtIns: ["things", "transcript", "mentions", "preferences"],
				facets: [{ name: "vikash.kanban", facet: kanbanWeb }],
				address: `/w/${pi}/t/${board}?view=${BoardView}`,
			},
			context,
		);
		page.render(<Page />);
	});

	afterEach(() => page.close(context));

	it("renders columns and cards, supports quick-add, moving, filtering, and hides edit controls for Viewers", async () => {
		await page.screen.findByText("Draft RFC");
		await page.screen.findByText("Fix auth bug");
		await page.screen.findByText("Backend Agent");

		// Quick-add a card into Todo
		const quickInput = document.querySelector(`[data-kanban-quick-add="${colTodo}"]`) as HTMLInputElement;
		assert.ok(quickInput !== null);
		await page.user.type(quickInput, "Write release notes{Enter}");
		await page.screen.findByText("Write release notes");

		// Move Draft RFC right into In Progress
		const moveRightBtn = document.querySelector('[data-kanban-move-right="card-1"]') as HTMLButtonElement;
		assert.ok(moveRightBtn !== null);
		await page.user.click(moveRightBtn);
		await waitFor(() => {
			const doingCol = document.querySelector(`[data-kanban-column="${colDoing}"]`);
			assert.ok(doingCol?.textContent?.includes("Draft RFC"));
		});

		// Filter by blocked shows only Fix auth bug
		const blockedFilter = document.querySelector('[data-kanban-filter="blocked"]') as HTMLButtonElement;
		await page.user.click(blockedFilter);
		await waitFor(() => {
			assert.ok(page.screen.queryByText("Draft RFC") === null);
			assert.ok(page.screen.queryByText("Fix auth bug") !== null);
		});

		// Reset filter
		await page.user.click(document.querySelector('[data-kanban-filter="all"]') as HTMLButtonElement);
		await page.screen.findByText("Draft RFC");

		// Drop to Read-only: write and manage buttons vanish
		page.behavior.setTicks(board, ["read"]);
		await waitFor(() => {
			assert.ok(document.querySelector("[data-kanban-new-card]") === null);
			assert.ok(document.querySelector("[data-kanban-manage-columns]") === null);
		});
		assert.deepEqual(page.errors, []);
	});

	it("opens card detail sheet to post comments, delegate an existing session, and send follow-up messages", async () => {
		await page.screen.findByText("Draft RFC");
		await page.user.click(document.querySelector('[data-kanban-open-card="card-1"]') as HTMLButtonElement);

		await waitFor(() => {
			assert.ok(document.querySelector('[data-kanban-card-sheet="card-1"]') !== null);
		});

		// Post a comment
		const commentBox = document.querySelector("[data-kanban-comment-input]") as HTMLTextAreaElement;
		await page.user.type(commentBox, "Ready for agent handoff.");
		await page.user.click(document.querySelector("[data-kanban-comment-submit]") as HTMLButtonElement);
		await page.screen.findByText("Ready for agent handoff.");

		// Delegate card-1 to Backend Agent
		await waitFor(() => {
			const select = document.querySelector("[data-kanban-session-select]") as HTMLSelectElement | null;
			assert.ok(select !== null && select.value === workerSession);
		});
		await page.user.click(document.querySelector("[data-kanban-delegate-submit]") as HTMLButtonElement);
		await waitFor(() => {
			assert.equal(delegatedCalls.length, 1);
			assert.ok(document.querySelector(`[data-kanban-assigned-session="${workerSession}"]`) !== null);
		});

		// Send a follow-up nudge to the assigned session
		const nudgeBox = document.querySelector("[data-kanban-nudge-input]") as HTMLTextAreaElement;
		await page.user.type(nudgeBox, "Ping: status check?");
		await page.user.click(document.querySelector("[data-kanban-nudge-send]") as HTMLButtonElement);
		await waitFor(() => {
			assert.equal(notifiedCalls.length, 1);
		});

		// Busy assigned session displays the Stop button
		assert.ok(document.querySelector("[data-kanban-stop-assignee]") !== null);
		assert.deepEqual(page.errors, []);
	});

	it("opens PM sheet to assign, pause/resume, and clear the board PM", async () => {
		await page.screen.findByText("Draft RFC");

		// Initially shows Assign PM button
		const assignBtn = document.querySelector("[data-kanban-assign-pm]") as HTMLButtonElement;
		assert.ok(assignBtn !== null);
		await page.user.click(assignBtn);

		await waitFor(() => {
			assert.ok(document.querySelector("[data-kanban-pm-sheet]") !== null);
		});

		// Switch to existing session mode and assign Backend Agent as PM
		await page.user.click(document.querySelector("[data-kanban-pm-mode-existing]") as HTMLButtonElement);
		await waitFor(() => {
			const sel = document.querySelector("[data-kanban-pm-session-select]") as HTMLSelectElement | null;
			assert.ok(sel !== null && sel.value === workerSession);
		});
		await page.user.click(document.querySelector("[data-kanban-pm-submit]") as HTMLButtonElement);

		await waitFor(() => {
			assert.ok(document.querySelector(`[data-kanban-pm-current="${workerSession}"]`) !== null);
			assert.ok(document.querySelector(`[data-kanban-pm-button="${workerSession}"]`) !== null);
		});

		// Pause notifications and verify badge updates
		await page.user.click(document.querySelector("[data-kanban-pm-toggle-pause]") as HTMLButtonElement);
		await waitFor(() => {
			const pill = document.querySelector(`[data-kanban-pm-button="${workerSession}"]`);
			assert.ok(pill?.textContent?.includes("(paused)"));
		});

		// Clear PM and verify Assign PM button returns
		await page.user.click(document.querySelector("[data-kanban-pm-clear]") as HTMLButtonElement);
		await waitFor(() => {
			assert.ok(document.querySelector("[data-kanban-assign-pm]") !== null);
		});
		assert.deepEqual(page.errors, []);
	});
});

describe("Kanban standalone App", () => {
	let page: PageStandIns;

	beforeEach(async () => {
		const columnsSource = standInRows("kanban-app-columns", ColumnsOrder, makeSeedColumns());
		const cardsSource = standInRows("kanban-app-cards", CardsOrder, makeSeedCards());

		page = await pageStandIns(
			{
				as: { person: ids.person("owner"), name: "Owner", owner: true },
				tree: {
					workspace: pi,
					kind: ids.kind("pi.things.pi"),
					name: "Global",
					things: [
						{
							thing: board,
							kind: BoardKind.name,
							name: "Ops Tracker",
							ticks: ["read", "write", "manage"],
							facts: {
								touchedAt: NOW,
								attention: "needs-you",
								summary: { cards: 2, assigned: 1, blocked: 1, columns: 3 },
							},
						},
					],
				},
				selections: [
					{
						selection: AllBoardsSelection,
						workspace: pi,
						rows: [board],
					},
				],
				serve: [
					columnsSource,
					cardsSource,
					makeBoardStandIn({
						columnsSource,
						cardsSource,
						commentsByCard: new Map(),
						sessionsList: [],
						delegatedCalls: [],
						notifiedCalls: [],
					}),
				],
				builtIns: ["things", "transcript", "mentions", "preferences"],
				facets: [{ name: "vikash.kanban", facet: kanbanWeb }],
				address: `/?app=${KanbanApp}`,
			},
			context,
		);
		page.render(<Page />);
	});

	afterEach(() => page.close(context));

	it("lists all boards in the Kanban App overview for the owner", async () => {
		await waitFor(() => {
			assert.ok(document.querySelector("[data-kanban-app]") !== null);
			assert.ok(document.querySelector(`[data-kanban-tile="${board}"]`) !== null);
		});
		const tile = document.querySelector(`[data-kanban-tile="${board}"]`);
		assert.ok(tile?.textContent?.includes("Ops Tracker"));
		assert.ok(tile?.textContent?.includes("2 cards"));
		assert.deepEqual(page.errors, []);
	});
});
