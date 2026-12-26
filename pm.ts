// Project Manager (PM) assignment, worker stop action, PM prompt-assignment service,
// coalesced ticket-activity notifications, and live run-failed watcher.
import {
	type Admission,
	type Admit,
	agentTool,
	allow,
	type Caller,
	type Ctx,
	constant,
	contribute,
	deny,
	epochNow,
	type FacetHost,
	forbidden,
	invalid,
	type PiRoamPrincipal,
	type Reference,
	reportError,
	SelectionList,
	type SessionId,
	sessionOf,
	uuidv7,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { setSessionInbox } from "@earendil-works/pi-roam/v1/server/agent-to-agent";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import { SAID_MAX, SessionControl, type SessionSummary, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	type BoardId,
	BoardKind,
	type BoardPm,
	type CardId,
	PmAssignments,
	PmUpdateEntry,
	type PmUpdateEntryData,
	type PmUpdateEvent,
	type SetPmInput,
	type SetPmResult,
	type StopAssigneeResult,
} from "./contract.ts";
import {
	assertCanUseSpawnLocation,
	boardHomeOf,
	boardNameOf,
	checkCallerMessageSession,
	ensureAssigneeBoardAccess,
	LiveSessionsSelection,
	readLiveSession,
	resolveAndAuthorizeSpawnContainer,
	type ServerHost,
	sessionModelOf,
} from "./delegation.ts";
import { messages } from "./messages.ts";
import { KanbanStore, PmNotifier } from "./own.server.ts";
import { kanbanPlugin } from "./plugin.ts";

/** How long to coalesce back-to-back events (e.g., `move_card` + `comment` in one script) into a single PM turn. */
const COALESCE_MS = 1_000;

const PM_WATCHER_SCREEN = kanbanPlugin.id("pm-run-watcher");

const ALLOWED: Admission<Record<string, never>> = allow({});
const DENIED: Admission<never> = deny("kanban: PM assignments are only visible to that session's own agent");

const ownSessionOrServer: Admit<typeof PmAssignments, PiRoamPrincipal> = ({ session }, principal) =>
	constant(
		principal.kind === "server" || (principal.kind === "worker" && principal.session === session) ? ALLOWED : DENIED,
	);

/**
 * Sets, spawns, clears, or pauses/resumes the Project Manager (PM) session assigned to `board`.
 * Requires `manage` (Editor+) on the board (enforced by the `BoardKind` tick).
 */
export async function setPmAction(args: {
	readonly host: ServerHost;
	readonly store: Reference<typeof KanbanStore>;
	readonly board: BoardId;
	readonly workspace: WorkspaceId;
	readonly caller: Caller;
	readonly input: SetPmInput;
	readonly ctx: Ctx<PiRoamPrincipal>;
}): Promise<SetPmResult> {
	const { host, store, board, workspace, caller, input, ctx } = args;

	// Pause/resume only on existing PM
	if (input.target === undefined) {
		const current = await store.readPm({ board }, ctx);
		if (current === null) {
			throw invalid("args", `kanban: board ${board} has no PM assigned`, {
				message: messages.message("errNoPm"),
			});
		}
		if (input.paused === undefined || input.paused === current.paused) {
			return { pm: current, spawned: false };
		}
		const { boardHome, boardName } = await host.root(
			async (root) => ({
				boardHome: await boardHomeOf(board, workspace, root),
				boardName: await boardNameOf(board, root),
			}),
			ctx,
		);
		const updated: BoardPm = { ...current, paused: input.paused };
		await store.setPm({ board, boardName, boardWorkspace: boardHome, pm: updated }, ctx);
		return { pm: updated, spawned: false };
	}

	// Clear PM
	if (input.target.kind === "clear") {
		await store.clearPm({ board }, ctx);
		return { pm: null, spawned: false };
	}

	const { boardHome, boardName } = await host.root(
		async (root) => ({
			boardHome: await boardHomeOf(board, workspace, root),
			boardName: await boardNameOf(board, root),
		}),
		ctx,
	);

	// Assign an existing live session as PM
	if (input.target.kind === "existing") {
		const chosenSession = input.target.session;
		const live = await host.root(async (root) => {
			const info = await readLiveSession(chosenSession, root);
			if (info === undefined) {
				throw invalid("args", `kanban: session ${chosenSession} is archived, removed, or not found`, {
					message: messages.message("errSessionGone"),
				});
			}
			const things = await root.get(Things, {});
			const madePrivateByRole = await ensureAssigneeBoardAccess(things, board, boardHome, info.session, root);
			if (madePrivateByRole && !info.isPrivate) {
				try {
					await setSessionInbox(info.session, "open", root);
					await store.markInboxOpen({ session: info.session }, root);
				} catch {
					// Agent-to-agent plugin may be off.
				}
			}
			return info;
		}, ctx);

		const pm: BoardPm = {
			session: live.session,
			label: live.name,
			assignedAt: epochNow(),
			assignedBy: caller,
			paused: input.paused ?? false,
		};
		await store.setPm({ board, boardName, boardWorkspace: boardHome, pm }, ctx);
		return { pm, spawned: false };
	}

	// Spawn a new shared PM session in the board's workspace (or requested container)
	const target = input.target;
	const shared = target.shared ?? true;
	const desiredName = (target.name ?? `${boardName} PM`).trim().slice(0, 200) || "Board PM";

	const created = await host.root(async (root) => {
		const container = await resolveAndAuthorizeSpawnContainer({
			caller,
			boardHome,
			requested: target.workspace,
			shared,
			root,
		});
		const things = await root.get(Things, {});
		await assertCanUseSpawnLocation(things, caller, container, target.location, root);
		const by =
			caller.kind === "person"
				? ({ kind: "person", person: caller.person } as const)
				: ({ kind: "plugin", plugin: kanbanPlugin.name, name: "Kanban" } as const);

		let resolvedModel = target.model;
		if (resolvedModel === undefined && caller.kind === "agent") {
			const defaults = await nearestDefaults(container, root);
			if (defaults.model === null) {
				const fallbackModel = await sessionModelOf(caller.session, root);
				if (fallbackModel !== null) resolvedModel = fallbackModel;
			}
		}

		const { workspace: newWs } = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: container,
				name: desiredName,
				input: {
					shared,
					...(resolvedModel === undefined ? {} : { model: resolvedModel }),
					...(target.location === undefined ? {} : { location: target.location }),
				},
				by,
			},
			root,
		);
		const newSession = sessionOf(newWs);
		const grantedOutside = await ensureAssigneeBoardAccess(things, board, boardHome, newSession, root);
		if (shared) {
			try {
				await setSessionInbox(newSession, "open", root);
				if (grantedOutside) await store.markInboxOpen({ session: newSession }, root);
			} catch {
				// Agent-to-agent plugin may be off; spawning still succeeds.
			}
		}
		return { session: newSession, name: desiredName };
	}, ctx);

	const pm: BoardPm = {
		session: created.session,
		label: created.name,
		assignedAt: epochNow(),
		assignedBy: caller,
		paused: input.paused ?? false,
	};
	await store.setPm({ board, boardName, boardWorkspace: boardHome, pm }, ctx);
	return { pm, spawned: true };
}

/** Stops the active run of the agent session currently assigned to `cardId`. */
export async function stopAssigneeAction(args: {
	readonly host: ServerHost;
	readonly store: Reference<typeof KanbanStore>;
	readonly board: BoardId;
	readonly caller: Caller;
	readonly cardId: CardId;
	readonly ctx: Ctx<PiRoamPrincipal>;
}): Promise<StopAssigneeResult> {
	const { host, store, board, caller, cardId, ctx } = args;
	const { card } = await store.readCard({ board, cardId }, ctx);
	if (card.assignee === null) {
		throw invalid("args", `kanban: card ${cardId} has no assigned session`, {
			message: messages.message("errNotAssigned"),
		});
	}
	const targetSession = card.assignee.session;

	return host.root(async (root) => {
		const live = await readLiveSession(targetSession, root);
		if (live === undefined) {
			throw invalid("args", `kanban: session ${targetSession} is archived, removed, or not found`, {
				message: messages.message("errSessionGone"),
			});
		}
		const check = await checkCallerMessageSession(caller, live, store, root);
		if (!check.ok) {
			throw forbidden(check.reason, { message: messages.message("errCannotSend") });
		}
		const control = await root.get(SessionControl, { session: targetSession });
		try {
			const { stopped } = await control.stop({}, root);
			return { session: targetSession, stopped };
		} finally {
			control.release();
		}
	}, ctx);
}

/** Formats the coalesced PM update message sent to the board's PM session. */
function formatPmUpdatePrompt(data: PmUpdateEntryData): string {
	const lines: string[] = [
		`Kanban PM update for card "${data.cardTitle}" on board "${data.boardName}":`,
		"",
		`- Board ID: ${data.board}`,
		`- Card ID: ${data.cardId}`,
		`- Current column: ${data.columnName}`,
		`- Agent: ${data.actorName || data.actorSession} (${data.actorSession})`,
		"",
		"Events:",
	];
	for (const ev of data.events) {
		switch (ev.kind) {
			case "moved":
				lines.push(`- Moved column: ${ev.fromColumn} → ${ev.toColumn}`);
				break;
			case "blocked":
				lines.push(`- Marked blocked${ev.reason ? `: ${ev.reason}` : ""}`);
				break;
			case "failed":
				lines.push(`- Delegated run failed${ev.reason ? `: ${ev.reason}` : ""}`);
				break;
			case "commented":
				lines.push(`- Commented:\n${ev.body}`);
				break;
		}
	}
	lines.push(
		"",
		`Check the card (\`${agentTool(BoardKind.name, "read_card")}\`) or agent (\`${agentTool(BoardKind.name, "assignee_status")}\`) if needed. ` +
			`Steer with \`${agentTool(BoardKind.name, "notify")}\` (or \`${agentTool(BoardKind.name, "stop_assignee")}\`) only if follow-up is required; ` +
			"do not send empty thanks/acknowledgements back to workers.",
	);
	const text = lines.join("\n");
	return text.length > SAID_MAX ? text.slice(0, SAID_MAX) : text;
}

/** Merges buffered PM events for the same `(board, cardId, actorSession)` within one coalesce window. */
function mergeEvents(existing: PmUpdateEvent[], incoming: PmUpdateEvent): void {
	if (incoming.kind === "moved") {
		const idx = existing.findIndex((e) => e.kind === "moved");
		if (idx !== -1) {
			const prev = existing[idx] as Extract<PmUpdateEvent, { kind: "moved" }>;
			if (prev.fromColumn === incoming.toColumn) {
				existing.splice(idx, 1);
			} else {
				existing[idx] = { kind: "moved", fromColumn: prev.fromColumn, toColumn: incoming.toColumn };
			}
			return;
		}
	} else if (incoming.kind === "blocked") {
		const idx = existing.findIndex((e) => e.kind === "blocked");
		if (idx !== -1) {
			existing[idx] = incoming;
			return;
		}
	} else if (incoming.kind === "failed") {
		const idx = existing.findIndex((e) => e.kind === "failed");
		if (idx !== -1) {
			existing[idx] = incoming;
			return;
		}
	}
	existing.push(incoming);
}

type PendingBatch = {
	readonly board: BoardId;
	readonly workspace: WorkspaceId | undefined;
	readonly cardId: CardId;
	readonly actorSession: SessionId;
	readonly events: PmUpdateEvent[];
	timer: ReturnType<typeof setTimeout>;
};

/**
 * Serves `PmAssignments`, `PmNotifier`, and the eager `pm-run-watcher` (which watches live sessions
 * for transitions into `"failed"` and notifies the assigned card's board PM).
 */
export function servePm(host: FacetHost<PiRoamPrincipal>): void {
	// 1. Remote `PmAssignments`: tells each session's worker which boards it is PM of.
	host.serve(
		PmAssignments,
		({ session }, _principal, _admitted, self) => {
			const store = self.get(KanbanStore, {});
			const doc = store.pmBoardsOfSession.at(session);
			return {
				boards: self.derive([doc], ([v]) => v.boards),
			};
		},
		{ admit: ownSessionOrServer },
	);

	// 2. Local `PmNotifier`: coalesces ticket-activity & run-failed events and delivers them to the board PM.
	host.serve(PmNotifier, (_params, self) => {
		const store = self.get(KanbanStore, {});
		const runtime = self.registry(ServerRuntime);
		const pending = new Map<string, PendingBatch>();
		let liveCtx: Ctx<PiRoamPrincipal> | undefined;

		const clearAllTimers = () => {
			for (const batch of pending.values()) clearTimeout(batch.timer);
			pending.clear();
		};

		const flush = async (key: string) => {
			const batch = pending.get(key);
			if (batch === undefined) return;
			pending.delete(key);
			if (batch.events.length === 0) return;

			const ctx = liveCtx;
			if (ctx === undefined || ctx.abortSignal?.aborted === true) return;

			try {
				const pm = await store.readPm({ board: batch.board }, ctx);
				if (pm === null || pm.paused || pm.session === batch.actorSession) return;

				const [{ card }, { columns }] = await Promise.all([
					store.readCard({ board: batch.board, cardId: batch.cardId }, ctx),
					store.readBoard({ board: batch.board, includeArchived: true }, ctx),
				]);
				if (card.archived) return;
				const columnName = columns.find((c) => c.id === card.columnId)?.name ?? "";

				await runtime.value.host.root(async (root) => {
					const [pmLive, actorLive, boardName, boardHome] = await Promise.all([
						readLiveSession(pm.session, root),
						readLiveSession(batch.actorSession, root),
						boardNameOf(batch.board, root),
						boardHomeOf(batch.board, batch.workspace ?? (pm.session as WorkspaceId), root),
					]);
					if (pmLive === undefined) return;

					const entryData: PmUpdateEntryData = {
						board: batch.board,
						boardWorkspace: boardHome,
						boardName,
						cardId: card.id,
						cardTitle: card.title,
						columnName,
						actorSession: batch.actorSession,
						actorName: actorLive?.name ?? card.assignee?.label ?? "",
						events: batch.events,
					};
					const text = formatPmUpdatePrompt(entryData);
					const control = await root.get(SessionControl, { session: pm.session });
					try {
						await control.send(
							{
								text,
								author: { kind: "plugin", plugin: kanbanPlugin.name, name: "Kanban" },
								entry: { kind: PmUpdateEntry.kind, data: entryData },
								requestId: `kanban:pm:${batch.board}:${card.id}:${uuidv7()}`,
								whenBusy: "followUp",
							},
							root,
						);
					} finally {
						control.release();
					}
				}, ctx);
			} catch (error) {
				if (liveCtx?.abortSignal?.aborted !== true) {
					reportError(`kanban: failed to deliver PM update for card ${batch.cardId}`, error, ctx);
				}
			}
		};

		self.onLive(async (ctx) => {
			liveCtx = ctx;
			ctx.abortSignal?.addEventListener("abort", clearAllTimers, { once: true });
		});

		return {
			enqueue: async ({ board, workspace, cardId, actorSession, event }, ctx) => {
				// Fast pre-check before scheduling a timer so boards without a PM pay zero timer overhead.
				const pm = await store.readPm({ board }, ctx);
				if (pm === null || pm.paused || pm.session === actorSession) return null;

				const key = `${board}:${cardId}:${actorSession}`;
				const existing = pending.get(key);
				if (existing !== undefined) {
					mergeEvents(existing.events, event);
					return null;
				}
				const batch: PendingBatch = {
					board,
					workspace,
					cardId,
					actorSession,
					events: [event],
					timer: setTimeout(() => {
						void flush(key);
					}, COALESCE_MS),
				};
				pending.set(key, batch);
				return null;
			},
		};
	});

	// 3. Eager watcher for delegated worker runs transitioning into `failed`.
	contribute(host, kanbanPlugin.id("pm-run-watcher"), (self) => {
		const store = self.get(KanbanStore, {});
		const notifier = self.get(PmNotifier, {});
		const things = self.get(Things, {});

		self.onLive(async (ctx) => {
			const lastRun = new Map<SessionId, string>();
			let seeded = false;

			const processRows = async (
				rows: readonly {
					readonly row: WorkspaceId | string;
					readonly attention: string;
					readonly summary: Record<string, unknown> | null;
				}[],
			) => {
				const currentIds = new Set<SessionId>();
				const newlyFailed: { session: SessionId; reason: string }[] = [];

				for (const item of rows) {
					const sid = sessionOf(item.row as WorkspaceId);
					currentIds.add(sid);
					const summary = item.summary as SessionSummary | null;
					const run = summary?.run ?? (item.attention === "failed" ? "failed" : "idle");
					const prev = lastRun.get(sid);
					lastRun.set(sid, run);
					if (seeded && run === "failed" && prev !== "failed") {
						newlyFailed.push({
							session: sid,
							reason: typeof summary?.reason === "string" ? summary.reason : "",
						});
					}
				}
				for (const known of [...lastRun.keys()]) {
					if (!currentIds.has(known)) lastRun.delete(known);
				}
				seeded = true;

				for (const failed of newlyFailed) {
					if (ctx.abortSignal?.aborted) return;
					try {
						const affected = await store.activePmCardsByAssignee({ session: failed.session }, ctx);
						for (const ref of affected) {
							await notifier.enqueue(
								{
									board: ref.board,
									cardId: ref.cardId,
									actorSession: failed.session,
									event: {
										kind: "failed",
										reason: failed.reason,
									},
								},
								ctx,
							);
						}
					} catch (error) {
						if (!ctx.abortSignal?.aborted) {
							reportError(`kanban: failed to notify PM of failed session ${failed.session}`, error, ctx);
						}
					}
				}
			};

			try {
				const pi = await things.pi({}, ctx);
				const list = await ctx.get(SelectionList, {
					screen: PM_WATCHER_SCREEN,
					selection: LiveSessionsSelection.name,
					workspace: pi,
				});
				const watch = await list.list.watch(ctx);
				const stop = () => {
					void watch.stop();
					list.release();
				};
				ctx.abortSignal?.addEventListener("abort", stop, { once: true });
				try {
					await processRows(watch.value.rows);
					watch.start(async (call) => {
						if (call.kind === "value") await processRows(call.value.rows);
					});
					await watch.closed;
				} finally {
					stop();
				}
			} catch (error) {
				if (ctx.abortSignal?.aborted !== true) {
					reportError("kanban: PM run-failed watcher stopped unexpectedly", error, ctx);
				}
			}
		});
	});
}
