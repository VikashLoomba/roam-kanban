// Server-side delegation, session lookup, status inspection, and message delivery for Kanban cards.
// Keeps delegation plain and focused: assign an existing Roam session or spawn a plain new Roam session
// (no worktrees or git magic), notify via SessionControl, and respect Roam's session/A2A access rules.
import {
	agentTool,
	type Caller,
	type Ctx,
	callerKeyOf,
	epochNow,
	forbidden,
	type Host,
	idOf,
	invalid,
	isChordError,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type Reference,
	RolePlaces,
	SelectionList,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { MessagesKind } from "@earendil-works/pi-roam/v1/agent-to-agent";
import type { InputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { makeWorkspace, People, SessionAccess, setRowFacts, Things } from "@earendil-works/pi-roam/v1/server";
import { setSessionInbox } from "@earendil-works/pi-roam/v1/server/agent-to-agent";
import {
	type ControlAnswer,
	SAID_MAX,
	SessionControl,
	type SessionSummary,
	SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import {
	type AssigneeStatus,
	type BoardId,
	BoardKind,
	type BoardSummary,
	type CardId,
	type CommentId,
	type DelegateCardInput,
	type DelegateResult,
	DelegationEntry,
	type DelegationEntryData,
	type KanbanCard,
	type NotifyAssigneeInput,
	type SessionOption,
} from "./contract.ts";
import { messages } from "./messages.ts";
import type { KanbanStore } from "./own.server.ts";
import { kanbanPlugin } from "./plugin.ts";

/** Selection used by the server to list live sessions under a place (e.g. an agent network's root). */
export const LiveSessionsSelection = kanbanPlugin.selection("live-sessions", {
	kinds: [SessionWorkspace],
	depth: "everything",
	sort: [{ by: "touchedAt", dir: "desc" }],
});

const LIST_SCREEN = kanbanPlugin.id("sessions-list");
const SESSIONS_CAP = 100;

export type ServerHost = Pick<Host<PiRoamPrincipal>, "root">;

/** Publishes updated board summary and touchedAt into the things layer so lists stay current. */
export async function publishBoardFacts(
	host: ServerHost,
	board: BoardId,
	summary: BoardSummary,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<void> {
	try {
		await host.root(async (root) => {
			const things = await root.get(Things, {});
			await setRowFacts(
				things,
				BoardKind,
				{
					row: board,
					touchedAt: epochNow(),
					attention: summary.blocked > 0 ? "needs-you" : "none",
					summary,
				},
				root,
			);
		}, ctx);
	} catch {
		// Row facts are best-effort metadata; never fail a committed board mutation over them.
	}
}

/** Resolves a human-readable display name for `caller` (person name, session name, or fallback). */
export async function resolveCallerName(host: ServerHost, caller: Caller, ctx: Ctx<PiRoamPrincipal>): Promise<string> {
	if (caller.kind === "server") return "System";
	return host.root(async (root) => {
		if (caller.kind === "person") {
			const people = await root.get(People, {});
			const found = await people.named({ person: caller.person }, root);
			return found?.name ?? "";
		}
		const live = await readLiveSession(caller.session, root);
		return live?.name ?? "";
	}, ctx);
}

/** Builds the `InputAuthor` used when sending a message to a session on behalf of `caller`. */
async function authorOfCaller(host: ServerHost, caller: Caller, ctx: Ctx<PiRoamPrincipal>): Promise<InputAuthor> {
	const name = await resolveCallerName(host, caller, ctx);
	if (caller.kind === "person") {
		return { kind: "person", person: caller.person, name: name || "Owner" };
	}
	if (caller.kind === "agent") {
		return { kind: "agent", session: caller.session, name: name || "Agent" };
	}
	return { kind: "plugin", plugin: kanbanPlugin.name, name: "Kanban" };
}

/** Basic metadata about a live session read as the server; `undefined` if archived, removed, or not a session. */
export type LiveSessionInfo = {
	readonly session: SessionId;
	readonly name: string;
	readonly parent: WorkspaceId | null;
	readonly isPrivate: boolean;
	readonly run: "idle" | "busy" | "failed" | "stopped";
};

/** Reads live session metadata as the server; returns `undefined` if gone/archived/non-session. */
export async function readLiveSession(
	session: WorkspaceId,
	root: Ctx<PiRoamPrincipal>,
): Promise<LiveSessionInfo | undefined> {
	let place: Reference<typeof Workspace>;
	try {
		place = await root.get(Workspace, { workspace: session });
	} catch (error) {
		if (isChordError(error, "forbidden")) return undefined;
		throw error;
	}
	try {
		const info = await until(place.info, () => true, root);
		if (info.kind !== SessionWorkspace.name) return undefined;
		const things = await root.get(Things, {});
		const [facts] = await things.factsOf({ rows: [session] }, root);
		const summary = facts?.summary as SessionSummary | null | undefined;
		const run = summary?.run ?? "idle";
		return {
			session: sessionOf(session),
			name: info.name,
			parent: info.parent,
			isPrivate: info.present && info.private,
			run,
		};
	} catch (error) {
		if (isChordError(error, "forbidden")) return undefined;
		throw error;
	} finally {
		place.release();
	}
}

/** Finds the nearest unhidden `pi.agent-to-agent.messages` thing in effect at `workspace`, if any. */
async function a2aNetworkOf(
	workspace: WorkspaceId,
	root: Ctx<PiRoamPrincipal>,
): Promise<{ readonly thing: string; readonly place: WorkspaceId } | undefined> {
	let list: Reference<typeof ThingsList>;
	try {
		list = await root.get(ThingsList, { workspace, kind: MessagesKind.name, from: "" });
	} catch (error) {
		if (isChordError(error, "forbidden")) return undefined;
		throw error;
	}
	try {
		const watched = await list.list.watch(root);
		await watched.stop();
		const nearest = watched.value.rows.findLast((row) => !row.hidden);
		if (nearest === undefined) return undefined;
		const thing = idOf(MessagesKind, nearest);
		if (thing === undefined) return undefined;
		return { thing, place: nearest.from ?? workspace };
	} catch (error) {
		if (isChordError(error, "forbidden")) return undefined;
		throw error;
	} finally {
		list.release();
	}
}

/**
 * Checks whether `caller` is permitted to send a message to `targetSession` directly.
 * - Person: must have `send` tick on the session's agent thing (`SessionAccess`).
 * - Agent: may send if targeting another live session where the caller is Admin, or in the same A2A network
 *   (with a non-private target, or one where caller is Admin); never messages itself.
 * - Server: allowed.
 */
async function canCallerMessageSession(
	caller: Caller,
	target: LiveSessionInfo,
	root: Ctx<PiRoamPrincipal>,
): Promise<boolean> {
	if (caller.kind === "server") return true;
	if (caller.kind === "person") {
		const access = await root.get(SessionAccess, {
			session: target.session,
			callerKey: callerKeyOf(caller),
		});
		try {
			const answer = await until(access.answer, (v) => v !== undefined, root);
			return answer?.ticks.includes("send") === true;
		} finally {
			access.release();
		}
	}
	// Agent caller
	if (caller.session === target.session) return false;
	const things = await root.get(Things, {});
	const adminAnswer = await things.answerOf(
		{ workspace: target.session, thing: target.session, callerKey: callerKeyOf(caller) },
		root,
	);
	if (adminAnswer?.ticks.includes("share") === true) return true;
	const [callerNet, targetNet] = await Promise.all([
		a2aNetworkOf(caller.session, root),
		a2aNetworkOf(target.session, root),
	]);
	if (callerNet !== undefined && targetNet !== undefined && callerNet.thing === targetNet.thing) {
		// Private sessions default to replies-only unless caller is Admin; non-private sessions in the same network are open.
		return !target.isPrivate;
	}
	return false;
}

/**
 * Lists live sessions visible to `caller` so owners and orchestrator agents can pick or inspect sessions.
 * For people, reads their `RolePlaces` (all live sessions they have a role in).
 * For agents, combines sessions in their A2A network (if any) and sessions from their `RolePlaces`.
 */
export async function listSessionsForCaller(
	host: ServerHost,
	caller: Caller,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<SessionOption[]> {
	const seen = new Map<SessionId, LiveSessionInfo>();

	// 1. Caller's own reachable sessions via RolePlaces (respects caller's permissions).
	if (caller.kind !== "server") {
		try {
			const places = await ctx.get(RolePlaces, {
				under: PI_WORKSPACE,
				kind: SessionWorkspace.name,
				containers: false,
				makes: "",
				activity: true,
			});
			try {
				const watched = await places.list.watch(ctx);
				const rows = watched.value.rows;
				await watched.stop();
				await host.root(async (root) => {
					for (const row of rows.slice(0, SESSIONS_CAP)) {
						const sid = sessionOf(row.workspace);
						const live = await readLiveSession(sid, root);
						if (live) seen.set(sid, live);
					}
				}, ctx);
			} finally {
				places.release();
			}
		} catch (error) {
			if (!isChordError(error, "forbidden")) throw error;
		}
	}

	// 2. For agent callers, also include sessions in the same A2A network (where an orchestrator agent can delegate).
	if (caller.kind === "agent") {
		await host.root(async (root) => {
			const net = await a2aNetworkOf(caller.session, root);
			if (net === undefined) return;
			const list = await root.get(SelectionList, {
				screen: `${LIST_SCREEN}:${caller.session}`,
				selection: LiveSessionsSelection.name,
				workspace: net.place,
			});
			try {
				const watched = await list.list.watch(root);
				const rows = watched.value.rows;
				await watched.stop();
				for (const row of rows.slice(0, SESSIONS_CAP)) {
					const sid = sessionOf(row.row as WorkspaceId);
					if (seen.has(sid)) continue;
					const live = await readLiveSession(sid, root);
					if (live === undefined) continue;
					const targetNet = await a2aNetworkOf(sid, root);
					if (targetNet?.thing === net.thing) seen.set(sid, live);
				}
			} finally {
				list.release();
			}
		}, ctx);
	}

	// 3. Evaluate canMessage for each candidate and return sorted by name.
	return host.root(async (root) => {
		const options: SessionOption[] = [];
		for (const live of seen.values()) {
			const canMessage = await canCallerMessageSession(caller, live, root);
			options.push({
				session: live.session,
				name: live.name,
				parent: live.parent,
				isPrivate: live.isPrivate,
				run: live.run,
				canMessage,
			});
		}
		options.sort((a, b) => a.name.localeCompare(b.name));
		return options;
	}, ctx);
}

/**
 * Reads live status and optionally recent answers of the session assigned to `cardId`.
 * Only exposes transcript answers (`control`) when the caller is allowed to read/message that session.
 */
export async function readAssigneeStatus(
	host: ServerHost,
	store: Reference<typeof KanbanStore>,
	board: BoardId,
	caller: Caller,
	cardId: CardId,
	entries: number | undefined,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<AssigneeStatus> {
	const { card } = await store.readCard({ board, cardId }, ctx);
	if (card.assignee === null) return { kind: "unassigned" };
	const targetSession = card.assignee.session;
	const fallbackLabel = card.assignee.label;

	return host.root(async (root) => {
		const live = await readLiveSession(targetSession, root);
		if (live === undefined) {
			return { kind: "gone", session: targetSession, label: fallbackLabel };
		}
		const canMessage = await canCallerMessageSession(caller, live, root);
		let canReadControl = canMessage;
		if (!canReadControl && caller.kind === "person") {
			const access = await root.get(SessionAccess, {
				session: targetSession,
				callerKey: callerKeyOf(caller),
			});
			try {
				const ans = await until(access.answer, (v) => v !== undefined, root);
				canReadControl = ans?.ticks.includes("read") === true;
			} finally {
				access.release();
			}
		}
		let control: ControlAnswer | undefined;
		if (canReadControl && entries !== undefined) {
			try {
				const ctrl = await root.get(SessionControl, { session: targetSession });
				try {
					control = await ctrl.answer({ entries }, root);
				} finally {
					ctrl.release();
				}
			} catch {
				// Worker may be unavailable or closing; still return live workspace metadata.
			}
		}
		return {
			kind: "live",
			session: live.session,
			name: live.name,
			isPrivate: live.isPrivate,
			run: live.run,
			canMessage,
			...(control === undefined ? {} : { control }),
		};
	}, ctx);
}

/** Finds a valid container workspace to spawn a new session in (never a leaf session). */
async function resolveSpawnContainer(
	boardWorkspace: WorkspaceId,
	requested: WorkspaceId | undefined,
	root: Ctx<PiRoamPrincipal>,
): Promise<WorkspaceId> {
	const candidate = requested ?? boardWorkspace;
	let place: Reference<typeof Workspace>;
	try {
		place = await root.get(Workspace, { workspace: candidate });
	} catch {
		throw invalid("args", `kanban: workspace ${candidate} is not reachable`, {
			message: messages.message("errCannotMakeSession"),
		});
	}
	try {
		const info = await until(place.info, () => true, root);
		// If the board lives inside a session (a leaf workspace) and no container was explicitly requested,
		// spawn the sibling session inside the session's parent container.
		if (info.kind === SessionWorkspace.name) {
			if (requested !== undefined) {
				throw invalid("args", "kanban: cannot spawn a session inside another session; pick a project or Global", {
					message: messages.message("errCannotMakeSession"),
				});
			}
			if (info.parent === null) {
				throw invalid("args", "kanban: this session has no parent workspace to spawn a sibling session in", {
					message: messages.message("errCannotMakeSession"),
				});
			}
			return info.parent;
		}
		return info.workspace;
	} finally {
		place.release();
	}
}

/** Verifies `caller` has permission to make a session in `container` (and Private if `shared === false`). */
async function assertCanMakeSession(
	caller: Caller,
	container: WorkspaceId,
	shared: boolean,
	root: Ctx<PiRoamPrincipal>,
): Promise<void> {
	if (caller.kind === "server") return;
	const things = await root.get(Things, {});
	const answer = await things.answerOf(
		{ workspace: container, thing: container, callerKey: callerKeyOf(caller) },
		root,
	);
	if (!answer?.makes?.includes(SessionWorkspace.name)) {
		throw forbidden(`kanban: you may not create a session in workspace ${container}`, {
			message: messages.message("errCannotMakeSession"),
		});
	}
	if (!shared && !answer.ticks.includes("share")) {
		throw forbidden(
			`kanban: creating a Private session in ${container} needs Admin there (pass shared: true instead)`,
			{
				message: messages.message("errCannotMakeSession"),
			},
		);
	}
}

/** Formats the delegation message delivered to the assigned agent session. */
function formatDelegationPrompt(args: {
	readonly board: BoardId;
	readonly boardName: string;
	readonly card: KanbanCard;
	readonly columnName: string;
	readonly instructions?: string;
}): string {
	const { board, boardName, card, columnName, instructions } = args;
	const lines: string[] = [
		`You have been assigned Kanban card "${card.title}" on board "${boardName}".`,
		"",
		`- Board ID: ${board}`,
		`- Card ID: ${card.id}`,
		`- Column: ${columnName}`,
		`- Priority: ${card.priority}`,
	];
	if (card.labels.length > 0) lines.push(`- Labels: ${card.labels.join(", ")}`);
	if (card.blocked) {
		lines.push(`- Blocked: yes${card.blockedReason ? ` (${card.blockedReason})` : ""}`);
	}
	if (card.reporterSession !== null) {
		lines.push(`- Reporter session: ${card.reporterSession}`);
	}
	if (card.description.trim().length > 0) {
		lines.push("", "Description:", card.description.trim());
	}
	if (instructions && instructions.trim().length > 0) {
		lines.push("", "Instructions:", instructions.trim());
	}
	lines.push(
		"",
		`Use the Kanban tools (\`${agentTool(BoardKind.name, "read")}\`, \`${agentTool(BoardKind.name, "move_card")}\`, ` +
			`\`${agentTool(BoardKind.name, "comment")}\`, \`${agentTool(BoardKind.name, "update_card")}\`) ` +
			"to update your progress on this card as you work.",
	);
	const text = lines.join("\n");
	return text.length > SAID_MAX ? text.slice(0, SAID_MAX) : text;
}

/** Formats a direct follow-up message sent to the assigned agent session. */
function formatNudgePrompt(args: {
	readonly board: BoardId;
	readonly boardName: string;
	readonly card: KanbanCard;
	readonly columnName: string;
	readonly message: string;
}): string {
	const { board, boardName, card, columnName, message } = args;
	const text = [
		`Message regarding Kanban card "${card.title}" (board "${boardName}", card ID ${card.id}, board ID ${board}, column ${columnName}):`,
		"",
		message.trim(),
	].join("\n");
	return text.length > SAID_MAX ? text.slice(0, SAID_MAX) : text;
}

/** Reads the board's current name as the server. */
async function boardNameOf(board: BoardId, root: Ctx<PiRoamPrincipal>): Promise<string> {
	const things = await root.get(Things, {});
	return (await things.nameOf({ thing: board }, root)) ?? "Kanban board";
}

/** Delivers an input with `DelegationEntry` to `targetSession` via `SessionControl`. */
async function deliverToSession(args: {
	readonly host: ServerHost;
	readonly targetSession: SessionId;
	readonly text: string;
	readonly caller: Caller;
	readonly entryData: DelegationEntryData;
	readonly requestId: string;
	readonly steer?: boolean;
	readonly ctx: Ctx<PiRoamPrincipal>;
}): Promise<void> {
	const { host, targetSession, text, caller, entryData, requestId, steer, ctx } = args;
	const author = await authorOfCaller(host, caller, ctx);
	await host.root(async (root) => {
		const control = await root.get(SessionControl, { session: targetSession });
		try {
			await control.send(
				{
					text,
					author,
					entry: { kind: DelegationEntry.kind, data: entryData },
					requestId,
					whenBusy: steer === true ? "steer" : "followUp",
				},
				root,
			);
		} finally {
			control.release();
		}
	}, ctx);
}

/**
 * Delegates a card to either an existing Roam session or a freshly spawned plain Roam session,
 * updates the card's assignee (and optional column), and optionally notifies the session.
 */
export async function delegateCardAction(args: {
	readonly host: ServerHost;
	readonly store: Reference<typeof KanbanStore>;
	readonly board: BoardId;
	readonly workspace: WorkspaceId;
	readonly caller: Caller;
	readonly input: DelegateCardInput;
	readonly ctx: Ctx<PiRoamPrincipal>;
}): Promise<DelegateResult> {
	const { host, store, board, workspace, caller, input, ctx } = args;
	const notify = input.notify ?? true;
	const { card: existingCard } = await store.readCard({ board, cardId: input.cardId }, ctx);
	const { columns } = await store.readBoard({ board, includeArchived: true }, ctx);

	let targetSession: SessionId;
	let sessionName: string;
	let spawned = false;

	if (input.target.kind === "existing") {
		const chosenSession = input.target.session;
		const checked = await host.root(async (root) => {
			const live = await readLiveSession(chosenSession, root);
			if (live === undefined) {
				throw invalid("args", `kanban: session ${chosenSession} is archived, removed, or not found`, {
					message: messages.message("errSessionGone"),
				});
			}
			const allowed = await canCallerMessageSession(caller, live, root);
			return { live, allowed };
		}, ctx);
		if (notify && !checked.allowed) {
			throw forbidden(`kanban: you cannot message session ${chosenSession}`, {
				message: messages.message("errCannotSend"),
			});
		}
		targetSession = checked.live.session;
		sessionName = checked.live.name;
	} else {
		const target = input.target;
		const shared = target.shared ?? true;
		const desiredName = (target.name ?? existingCard.title).trim().slice(0, 200) || "Delegated task";
		const created = await host.root(async (root) => {
			const container = await resolveSpawnContainer(workspace, target.workspace, root);
			await assertCanMakeSession(caller, container, shared, root);
			const things = await root.get(Things, {});
			const by =
				caller.kind === "person"
					? ({ kind: "person", person: caller.person } as const)
					: caller.kind === "agent"
						? ({ kind: "agent", session: caller.session } as const)
						: ({ kind: "plugin", plugin: kanbanPlugin.name, name: "Kanban" } as const);
			const { workspace: newWs } = await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace: container,
					name: desiredName,
					input: {
						shared,
						...(target.model === undefined ? {} : { model: target.model }),
					},
					by,
				},
				root,
			);
			const newSession = sessionOf(newWs);
			// Ensure a newly spawned shared session is reachable by A2A peers when agent-to-agent is active.
			if (shared) {
				try {
					await setSessionInbox(newSession, "open", root);
				} catch {
					// Agent-to-agent plugin may be off; spawning still succeeds.
				}
			}
			// Grant the new session's agent write access to the board if it does not already inherit write access
			// (e.g., if the board lives in a sibling session or restricted place).
			const boardAccess = await things.answerOf(
				{ workspace, thing: board, callerKey: callerKeyOf({ kind: "agent", session: newSession }) },
				root,
			);
			if (!boardAccess?.ticks.includes("write")) {
				try {
					const boardPlace = await root.get(Workspace, { workspace });
					try {
						const share = withTicks(boardPlace, "share");
						if (share !== undefined) {
							await share.setRole(
								{
									thing: board,
									party: { kind: "agent", session: newSession },
									role: "participant",
								},
								root,
							);
						}
					} finally {
						boardPlace.release();
					}
				} catch {
					// Best-effort: if the board's place doesn't accept a thing role row, ignore.
				}
			}
			return { session: newSession, name: desiredName };
		}, ctx);
		targetSession = created.session;
		sessionName = created.name;
		spawned = true;
	}

	const now = epochNow();
	const { card: assignedCard, summary } = await store.setAssignee(
		{
			board,
			cardId: input.cardId,
			assignee: {
				session: targetSession,
				label: sessionName,
				assignedAt: now,
				assignedBy: caller,
				lastNotifiedAt: null,
			},
			...(input.moveToColumnId === undefined ? {} : { moveToColumnId: input.moveToColumnId }),
		},
		ctx,
	);
	await publishBoardFacts(host, board, summary, ctx);

	let finalCard = assignedCard;
	let notified = false;
	let note: string | undefined;

	if (notify) {
		const columnName = columns.find((c) => c.id === assignedCard.columnId)?.name ?? "";
		const boardName = await host.root((root) => boardNameOf(board, root), ctx);
		const text = formatDelegationPrompt({
			board,
			boardName,
			card: assignedCard,
			columnName,
			instructions: input.instructions,
		});
		const requestId = `kanban:delegate:${board}:${assignedCard.id}:${input.requestId ?? uuidv7()}`;
		try {
			await deliverToSession({
				host,
				targetSession,
				text,
				caller,
				entryData: {
					board,
					boardWorkspace: workspace,
					boardName,
					cardId: assignedCard.id,
					cardTitle: assignedCard.title,
					columnName,
					message: input.instructions?.trim() || assignedCard.description.trim() || assignedCard.title,
				},
				requestId,
				steer: input.steer,
				ctx,
			});
			notified = true;
			const touched = await store.touchNotified(
				{ board, cardId: assignedCard.id, session: targetSession, at: epochNow() },
				ctx,
			);
			if (touched !== null) finalCard = touched;
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			note = `Assigned to ${sessionName}, but notification failed: ${why}`;
		}
	}

	return {
		card: finalCard,
		session: targetSession,
		sessionName,
		spawned,
		notified,
		...(note === undefined ? {} : { note }),
	};
}

/** Sends a direct message to the session currently assigned to `input.cardId`. */
export async function notifyAssigneeAction(args: {
	readonly host: ServerHost;
	readonly store: Reference<typeof KanbanStore>;
	readonly board: BoardId;
	readonly workspace: WorkspaceId;
	readonly caller: Caller;
	readonly input: NotifyAssigneeInput;
	readonly ctx: Ctx<PiRoamPrincipal>;
}): Promise<{ session: SessionId; commentId?: CommentId }> {
	const { host, store, board, workspace, caller, input, ctx } = args;
	const { card } = await store.readCard({ board, cardId: input.cardId }, ctx);
	if (card.assignee === null) {
		throw invalid("args", `kanban: card ${input.cardId} has no assigned session`, {
			message: messages.message("errNotAssigned"),
		});
	}
	const targetSession = card.assignee.session;
	const { columns } = await store.readBoard({ board, includeArchived: true }, ctx);
	const columnName = columns.find((c) => c.id === card.columnId)?.name ?? "";

	const { boardName } = await host.root(async (root) => {
		const live = await readLiveSession(targetSession, root);
		if (live === undefined) {
			throw invalid("args", `kanban: session ${targetSession} is archived, removed, or not found`, {
				message: messages.message("errSessionGone"),
			});
		}
		const allowed = await canCallerMessageSession(caller, live, root);
		if (!allowed) {
			throw forbidden(`kanban: you cannot message session ${targetSession}`, {
				message: messages.message("errCannotSend"),
			});
		}
		return { boardName: await boardNameOf(board, root) };
	}, ctx);

	const text = formatNudgePrompt({
		board,
		boardName,
		card,
		columnName,
		message: input.message,
	});
	const requestId = `kanban:notify:${board}:${card.id}:${input.requestId ?? uuidv7()}`;
	await deliverToSession({
		host,
		targetSession,
		text,
		caller,
		entryData: {
			board,
			boardWorkspace: workspace,
			boardName,
			cardId: card.id,
			cardTitle: card.title,
			columnName,
			message: input.message.trim(),
		},
		requestId,
		steer: input.steer,
		ctx,
	});

	await store.touchNotified({ board, cardId: card.id, session: targetSession, at: epochNow() }, ctx);

	let commentId: CommentId | undefined;
	if (input.recordAsComment ?? true) {
		const authorName = await resolveCallerName(host, caller, ctx);
		const comment = await store.addComment(
			{
				board,
				cardId: card.id,
				author: caller,
				authorName,
				body: input.message.trim(),
			},
			ctx,
		);
		commentId = comment.id;
	}

	return commentId === undefined ? { session: targetSession } : { session: targetSession, commentId };
}
