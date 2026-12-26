// The Kanban plugin on the server: registers `KanbanStore`, the `AllBoardsSelection` & `LiveSessionsSelection`
// selections, and `BoardKind` via `thingServer`.
import { defineFacet, epochNow } from "@earendil-works/pi-roam/v1";
import { ServerRuntime, serveSelections, setRowFacts, Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import { AllBoardsSelection, BoardKind } from "./contract.ts";
import {
	delegateCardAction,
	LiveSessionsSelection,
	listSessionsForCaller,
	notifyAssigneeAction,
	publishBoardFacts,
	readAssigneeStatus,
	readLiveSession,
	resolveCallerName,
	type ServerHost,
} from "./delegation.ts";
import { KanbanStore, PmNotifier } from "./own.server.ts";
import { servePm, setPmAction, stopAssigneeAction } from "./pm.ts";
import { serveStore } from "./store.ts";

export default defineFacet((host, self) => {
	serveStore(host);
	serveSelections(host, [AllBoardsSelection, LiveSessionsSelection]);
	servePm(host);
	// Forget any Kanban-opened session inbox record and PM assignments when a session is permanently removed.
	self.contribute(SessionRemoved, async (session, ctx) => {
		await (await ctx.get(KanbanStore, {})).forgetSession({ session }, ctx);
	});

	thingServer(host, BoardKind, {
		accepts: {
			1: {
				methods: {
					// v1 callers send the same shape without `location` on `spawn`, which is optional in v2/v3.
					delegateCard: { args: (old) => old },
				},
			},
			2: {},
		},
		implement: ({ thing, workspace, caller, self }) => {
			const store = self.get(KanbanStore, {});
			const pmDoc = store.pmOfBoard.at(thing);
			const notifier = self.get(PmNotifier, {});
			const runtime = self.registry(ServerRuntime);
			const serverHost: ServerHost = { root: (fn, ctx) => runtime.value.host.root(fn, ctx) };
			const board = { board: thing };

			return {
				columns: () => self.list("columns", [[store.columns.ofBoard, board]]).value,
				cards: () => self.list("cards", [[store.cards.ofBoard, board]]).value,
				pm: () => self.derive([pmDoc], ([v]) => v.pm),

				readBoard: ({ includeArchived }, ctx) =>
					store.readBoard({ board: thing, ...(includeArchived === undefined ? {} : { includeArchived }) }, ctx),

				readCard: ({ cardId }, ctx) => store.readCard({ board: thing, cardId }, ctx),

				listSessions: (_args, ctx) =>
					listSessionsForCaller(serverHost, store, thing, workspace, caller, ctx).then((sessions) => ({
						sessions,
					})),

				assigneeStatus: ({ cardId, entries }, ctx) =>
					readAssigneeStatus(serverHost, store, thing, caller, cardId, entries, ctx),

				addCard: async (input, ctx) => {
					let assigneeLabel: string | undefined;
					if (input.assigneeSession !== undefined) {
						const live = await serverHost.root((root) => readLiveSession(input.assigneeSession!, root), ctx);
						assigneeLabel = live?.name;
					}
					const { card, summary } = await store.addCard(
						{
							board: thing,
							input,
							author: caller,
							...(assigneeLabel === undefined ? {} : { assigneeLabel }),
						},
						ctx,
					);
					await publishBoardFacts(serverHost, thing, summary, ctx);
					return card;
				},

				updateCard: async (input, ctx) => {
					const { card, summary, previousBlocked, previousBlockedReason } = await store.updateCard(
						{ board: thing, input },
						ctx,
					);
					await publishBoardFacts(serverHost, thing, summary, ctx);
					if (
						caller.kind === "agent" &&
						card.blocked &&
						(!previousBlocked || card.blockedReason !== previousBlockedReason)
					) {
						void notifier
							.enqueue(
								{
									board: thing,
									workspace,
									cardId: card.id,
									actorSession: caller.session,
									event: { kind: "blocked", blocked: true, reason: card.blockedReason },
								},
								ctx,
							)
							.catch(() => {});
					}
					return card;
				},

				moveCard: async (input, ctx) => {
					const { card, summary, previousColumnId } = await store.moveCard({ board: thing, input }, ctx);
					await publishBoardFacts(serverHost, thing, summary, ctx);
					if (caller.kind === "agent" && previousColumnId !== card.columnId) {
						try {
							const { columns } = await store.readBoard({ board: thing, includeArchived: true }, ctx);
							const fromColumn = columns.find((c) => c.id === previousColumnId)?.name ?? previousColumnId;
							const toColumn = columns.find((c) => c.id === card.columnId)?.name ?? card.columnId;
							void notifier
								.enqueue(
									{
										board: thing,
										workspace,
										cardId: card.id,
										actorSession: caller.session,
										event: { kind: "moved", fromColumn, toColumn },
									},
									ctx,
								)
								.catch(() => {});
						} catch {
							// Best-effort PM notification.
						}
					}
					return card;
				},

				deleteCard: async ({ cardId }, ctx) => {
					const summary = await store.deleteCard({ board: thing, cardId }, ctx);
					await publishBoardFacts(serverHost, thing, summary, ctx);
					return null;
				},

				addComment: async ({ cardId, body }, ctx) => {
					const authorName = await resolveCallerName(serverHost, caller, ctx);
					const comment = await store.addComment({ board: thing, cardId, author: caller, authorName, body }, ctx);
					if (caller.kind === "agent") {
						void notifier
							.enqueue(
								{
									board: thing,
									workspace,
									cardId,
									actorSession: caller.session,
									event: { kind: "commented", body: comment.body },
								},
								ctx,
							)
							.catch(() => {});
					}
					return comment;
				},

				delegateCard: (input, ctx) =>
					delegateCardAction({
						host: serverHost,
						store,
						board: thing,
						workspace,
						caller,
						input,
						ctx,
					}),

				unassignCard: async ({ cardId }, ctx) => {
					const { card, summary } = await store.setAssignee({ board: thing, cardId, assignee: null }, ctx);
					await publishBoardFacts(serverHost, thing, summary, ctx);
					return card;
				},

				notifyAssignee: (input, ctx) =>
					notifyAssigneeAction({
						host: serverHost,
						store,
						board: thing,
						workspace,
						caller,
						input,
						ctx,
					}),

				stopAssignee: ({ cardId }, ctx) =>
					stopAssigneeAction({
						host: serverHost,
						store,
						board: thing,
						caller,
						cardId,
						ctx,
					}),

				setPm: (input, ctx) =>
					setPmAction({
						host: serverHost,
						store,
						board: thing,
						workspace,
						caller,
						input,
						ctx,
					}),

				addColumn: async ({ name, wipLimit }, ctx) => {
					const { column, summary } = await store.addColumn(
						{ board: thing, name, ...(wipLimit === undefined ? {} : { wipLimit }) },
						ctx,
					);
					await publishBoardFacts(serverHost, thing, summary, ctx);
					return column;
				},

				updateColumn: ({ columnId, name, wipLimit }, ctx) =>
					store.updateColumn(
						{
							board: thing,
							columnId,
							...(name === undefined ? {} : { name }),
							...(wipLimit === undefined ? {} : { wipLimit }),
						},
						ctx,
					),

				reorderColumns: ({ columnIds }, ctx) => store.reorderColumns({ board: thing, columnIds }, ctx),

				deleteColumn: async ({ columnId, moveCardsTo }, ctx) => {
					const summary = await store.deleteColumn(
						{ board: thing, columnId, ...(moveCardsTo === undefined ? {} : { moveCardsTo }) },
						ctx,
					);
					await publishBoardFacts(serverHost, thing, summary, ctx);
					return null;
				},
			};
		},

		making: async ({ thing, input }, ctx) => {
			const store = await ctx.get(KanbanStore, {});
			await store.initBoard(
				{ board: thing, ...(input.columns === undefined ? {} : { columns: input.columns }) },
				ctx,
			);
		},

		made: async ({ thing }, ctx) => {
			const store = await ctx.get(KanbanStore, {});
			const summary = await store.summaryOf({ board: thing }, ctx);
			try {
				const things = await ctx.get(Things, {});
				await setRowFacts(
					things,
					BoardKind,
					{
						row: thing,
						touchedAt: epochNow(),
						attention: summary.blocked > 0 ? "needs-you" : "none",
						summary,
					},
					ctx,
				);
			} catch {
				// Best-effort initial summary publish; board operations will refresh it.
			}
		},

		deleted: async (thing, ctx) => {
			await (await ctx.get(KanbanStore, {})).dropBoard({ board: thing }, ctx);
		},
	});
});
