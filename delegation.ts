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
	ThingPlace,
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
import { checkMachine, machineAnswer } from "@earendil-works/pi-roam/v1/server/environments";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import {
	AgentKind,
	type ControlAnswer,
	type LocationChoiceInputOrNull,
	type ModelChoiceOrNull,
	SAID_MAX,
	SessionControl,
	type SessionSummary,
	SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import {
	type AssigneeStatus,
	type BoardId,
	BoardKind,
	type BoardPm,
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

/** Selection used by the server to list live sessions under a place (e.g. a project or agent network root). */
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

/** Finds the workspace where `board` actually lives (not a child session it came down to). */
export async function boardHomeOf(
	board: BoardId,
	fallback: WorkspaceId,
	root: Ctx<PiRoamPrincipal>,
): Promise<WorkspaceId> {
	let place: Reference<typeof ThingPlace>;
	try {
		place = await root.get(ThingPlace, { thing: board });
	} catch {
		return fallback;
	}
	try {
		const ws = await until(place.workspace, (w) => w !== "", root);
		return ws;
	} catch {
		return fallback;
	} finally {
		place.release();
	}
}

/** Resolves the container workspace for `ws` (its parent if `ws` is a session, else `ws` itself); `null` if unavailable. */
async function containerOfWorkspace(ws: WorkspaceId, root: Ctx<PiRoamPrincipal>): Promise<WorkspaceId | null> {
	let place: Reference<typeof Workspace>;
	try {
		place = await root.get(Workspace, { workspace: ws });
	} catch (error) {
		if (isChordError(error, "forbidden")) return null;
		throw error;
	}
	try {
		const info = await until(place.info, () => true, root);
		return info.kind === SessionWorkspace.name ? info.parent : info.workspace;
	} catch (error) {
		if (isChordError(error, "forbidden")) return null;
		throw error;
	} finally {
		place.release();
	}
}

/** Walks workspace ancestors from `start` up to Pi (inclusive). */
async function workspaceAncestors(start: WorkspaceId, root: Ctx<PiRoamPrincipal>): Promise<WorkspaceId[]> {
	const chain: WorkspaceId[] = [];
	let current: WorkspaceId | null = start;
	const visited = new Set<WorkspaceId>();
	while (current !== null && !visited.has(current)) {
		visited.add(current);
		let place: Reference<typeof Workspace>;
		try {
			place = await root.get(Workspace, { workspace: current });
		} catch (error) {
			if (isChordError(error, "forbidden")) break;
			throw error;
		}
		try {
			const info = await until(place.info, () => true, root);
			chain.push(info.workspace);
			current = info.parent;
		} catch (error) {
			if (isChordError(error, "forbidden")) break;
			throw error;
		} finally {
			place.release();
		}
	}
	return chain;
}

/** Reads a session's currently configured model, used as fallback when SessionDefaults has no model set. */
export async function sessionModelOf(session: SessionId, root: Ctx<PiRoamPrincipal>): Promise<ModelChoiceOrNull> {
	let list: Reference<typeof ThingsList>;
	try {
		list = await root.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "here" });
	} catch {
		return null;
	}
	try {
		const watched = await list.list.watch(root);
		const row = watched.value.rows[0];
		await watched.stop();
		if (row === undefined) return null;
		const agentId = idOf(AgentKind, row);
		if (agentId === undefined) return null;
		const agent = await root.get(AgentKind.contract, { workspace: session, thing: agentId });
		try {
			return await until(agent.model, () => true, root);
		} finally {
			agent.release();
		}
	} catch {
		return null;
	} finally {
		list.release();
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

type MessageCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Checks whether `caller` is permitted to send a message to `target` directly, returning a clear refusal reason when not.
 * - Person: must have `send` tick on the session's agent thing (`SessionAccess`).
 * - Agent: may send if targeting another live session where the caller is Admin, or in the same A2A network
 *   when the target session is shared (`!isPrivate`); never messages itself.
 * - Server: allowed.
 */
export async function checkCallerMessageSession(
	caller: Caller,
	target: LiveSessionInfo,
	store: Reference<typeof KanbanStore>,
	root: Ctx<PiRoamPrincipal>,
): Promise<MessageCheck> {
	if (caller.kind === "server") return { ok: true };
	if (caller.kind === "person") {
		const access = await root.get(SessionAccess, {
			session: target.session,
			callerKey: callerKeyOf(caller),
		});
		try {
			const answer = await until(access.answer, (v) => v !== undefined, root);
			return answer?.ticks.includes("send") === true
				? { ok: true }
				: {
						ok: false,
						reason: `kanban: you do not have Send permission on session "${target.name}" (${target.session})`,
					};
		} finally {
			access.release();
		}
	}
	if (caller.session === target.session) {
		return { ok: false, reason: "kanban: cannot send a notification message to your own session" };
	}
	const things = await root.get(Things, {});
	const adminAnswer = await things.answerOf(
		{ workspace: target.session, thing: target.session, callerKey: callerKeyOf(caller) },
		root,
	);
	if (adminAnswer?.ticks.includes("share") === true) return { ok: true };
	const [callerNet, targetNet] = await Promise.all([
		a2aNetworkOf(caller.session, root),
		a2aNetworkOf(target.session, root),
	]);
	if (callerNet === undefined) {
		return {
			ok: false,
			reason:
				"kanban: your session has no Agent to agent network in effect; enable Agent to agent or ask for Admin on the target session",
		};
	}
	if (targetNet === undefined) {
		return {
			ok: false,
			reason: `kanban: session "${target.name}" (${target.session}) has no Agent to agent network in effect`,
		};
	}
	if (callerNet.thing !== targetNet.thing) {
		return {
			ok: false,
			reason: `kanban: session "${target.name}" (${target.session}) is in a different Agent to agent network than your session`,
		};
	}
	if (target.isPrivate) {
		// Sessions spawned with `shared: true` whose board lives outside their ancestor chain receive a direct board role
		// row, which Roam automatically marks Private while keeping the inbox we explicitly opened while Private.
		const openedByKanban = await store.isInboxOpen({ session: target.session }, root);
		if (openedByKanban) return { ok: true };
		return {
			ok: false,
			reason: `kanban: session "${target.name}" (${target.session}) is Private; make it shared, pass notify: false to assign without messaging, or spawn a new shared session`,
		};
	}
	return { ok: true };
}

/** Collects live sessions under `scope` from `LiveSessionsSelection` into `seen` (optionally filtering to an A2A network). */
async function collectSessionsUnder(args: {
	readonly scope: WorkspaceId;
	readonly screenKey: string;
	readonly requiredNetwork?: string;
	readonly seen: Map<SessionId, LiveSessionInfo>;
	readonly root: Ctx<PiRoamPrincipal>;
}): Promise<void> {
	const { scope, screenKey, requiredNetwork, seen, root } = args;
	let list: Reference<typeof SelectionList>;
	try {
		list = await root.get(SelectionList, {
			screen: `${LIST_SCREEN}:${screenKey}`,
			selection: LiveSessionsSelection.name,
			workspace: scope,
		});
	} catch (error) {
		if (isChordError(error, "forbidden")) return;
		throw error;
	}
	try {
		const watched = await list.list.watch(root);
		const rows = watched.value.rows;
		await watched.stop();
		for (const row of rows.slice(0, SESSIONS_CAP)) {
			const sid = sessionOf(row.row as WorkspaceId);
			if (seen.has(sid)) continue;
			const live = await readLiveSession(sid, root);
			if (live === undefined) continue;
			if (requiredNetwork !== undefined) {
				const targetNet = await a2aNetworkOf(sid, root);
				if (targetNet?.thing !== requiredNetwork) continue;
			}
			seen.set(sid, live);
		}
	} finally {
		list.release();
	}
}

/**
 * Lists live sessions visible to `caller` so owners and orchestrator agents can pick or inspect sessions.
 * For people, reads their `RolePlaces`.
 * For agents, prioritizes sibling sessions in their own project/parent and board's project, plus their A2A network.
 */
export async function listSessionsForCaller(
	host: ServerHost,
	store: Reference<typeof KanbanStore>,
	board: BoardId,
	workspace: WorkspaceId,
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

	// 2. For agent callers, prioritize sibling sessions in the same project/parent and board container, then A2A network.
	if (caller.kind === "agent") {
		await host.root(async (root) => {
			const net = await a2aNetworkOf(caller.session, root);
			const callerLive = await readLiveSession(caller.session, root);
			const boardHome = await boardHomeOf(board, workspace, root);
			const boardContainer = await containerOfWorkspace(boardHome, root);

			// Sibling sessions in the caller's own project/parent (filtered to same A2A network when one is in effect).
			if (callerLive?.parent) {
				await collectSessionsUnder({
					scope: callerLive.parent,
					screenKey: `${caller.session}:parent`,
					requiredNetwork: net?.thing,
					seen,
					root,
				});
			}
			// Sessions in the board's own project container (if different from caller's parent).
			if (boardContainer && boardContainer !== callerLive?.parent) {
				await collectSessionsUnder({
					scope: boardContainer,
					screenKey: `${caller.session}:board`,
					requiredNetwork: net?.thing,
					seen,
					root,
				});
			}
			// Other sessions across the caller's A2A network.
			if (net !== undefined) {
				await collectSessionsUnder({
					scope: net.place,
					screenKey: `${caller.session}:net`,
					requiredNetwork: net.thing,
					seen,
					root,
				});
			}
		}, ctx);
	}

	// 3. Evaluate canMessage for each candidate and return sorted by name.
	return host.root(async (root) => {
		const options: SessionOption[] = [];
		for (const live of seen.values()) {
			const check = await checkCallerMessageSession(caller, live, store, root);
			options.push({
				session: live.session,
				name: live.name,
				parent: live.parent,
				isPrivate: live.isPrivate,
				run: live.run,
				canMessage: check.ok,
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
		const check = await checkCallerMessageSession(caller, live, store, root);
		const isSelf = caller.kind === "agent" && caller.session === targetSession;
		let canReadControl = check.ok || isSelf;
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
			canMessage: check.ok,
			...(control === undefined ? {} : { control }),
		};
	}, ctx);
}

/**
 * Resolves the container workspace for spawning a plain new Roam session and enforces authorization:
 * - Persons must hold Make for `SessionWorkspace` at `container` (and Admin if `shared: false`).
 * - Agents (already holding `write` on the board!) may spawn a sibling session in their own parent workspace
 *   (e.g. their Project) OR in the board's home container workspace (e.g. the Project owning the board), OR in
 *   any workspace where they explicitly hold Make for `SessionWorkspace`. Requesting `shared: false` still requires Admin.
 */
export async function resolveAndAuthorizeSpawnContainer(args: {
	readonly caller: Caller;
	readonly boardHome: WorkspaceId;
	readonly requested: WorkspaceId | undefined;
	readonly shared: boolean;
	readonly root: Ctx<PiRoamPrincipal>;
}): Promise<WorkspaceId> {
	const { caller, boardHome, requested, shared, root } = args;
	const boardHomeContainer = await containerOfWorkspace(boardHome, root);
	const callerParent =
		caller.kind === "agent" ? ((await readLiveSession(caller.session, root))?.parent ?? null) : null;

	let container: WorkspaceId;
	if (requested !== undefined) {
		let place: Reference<typeof Workspace>;
		try {
			place = await root.get(Workspace, { workspace: requested });
		} catch {
			throw invalid("args", `kanban: workspace ${requested} is not reachable`, {
				message: messages.message("errCannotMakeSession"),
			});
		}
		try {
			const info = await until(place.info, () => true, root);
			if (info.kind === SessionWorkspace.name) {
				// If an agent passes its own session or the board's session, resolve smoothly to its parent container.
				const isOwnOrBoardSession =
					(caller.kind === "agent" && info.workspace === caller.session) || info.workspace === boardHome;
				if (!isOwnOrBoardSession) {
					throw invalid(
						"args",
						"kanban: cannot spawn a session inside another session; pick a project or Global",
						{
							message: messages.message("errCannotMakeSession"),
						},
					);
				}
				if (info.parent === null) {
					throw invalid("args", "kanban: this session has no parent workspace to spawn a sibling session in", {
						message: messages.message("errCannotMakeSession"),
					});
				}
				container = info.parent;
			} else {
				container = info.workspace;
			}
		} finally {
			place.release();
		}
	} else if (caller.kind === "agent") {
		// Default to the more specific container: if the caller lives inside a project below the board's container
		// (e.g., Global board, project session), spawn inside the caller's project so project folder/defaults apply.
		if (callerParent !== null && boardHomeContainer !== null) {
			const callerAncestors = await workspaceAncestors(callerParent, root);
			container =
				callerParent !== boardHomeContainer && callerAncestors.includes(boardHomeContainer)
					? callerParent
					: boardHomeContainer;
		} else {
			const chosen = callerParent ?? boardHomeContainer;
			if (chosen === null) {
				throw invalid("args", "kanban: could not find a container workspace to spawn a session in", {
					message: messages.message("errCannotMakeSession"),
				});
			}
			container = chosen;
		}
	} else {
		if (boardHomeContainer === null) {
			throw invalid("args", "kanban: could not find a container workspace to spawn a session in", {
				message: messages.message("errCannotMakeSession"),
			});
		}
		container = boardHomeContainer;
	}

	if (caller.kind === "server") return container;

	const things = await root.get(Things, {});
	const answer = await things.answerOf(
		{ workspace: container, thing: container, callerKey: callerKeyOf(caller) },
		root,
	);
	const hasDirectMake = answer?.makes?.includes(SessionWorkspace.name) === true;

	if (caller.kind === "person") {
		if (!hasDirectMake) {
			throw forbidden(`kanban: you may not create a session in workspace ${container}`, {
				message: messages.message("errCannotMakeSession"),
			});
		}
		if (!shared && !answer?.ticks.includes("share")) {
			throw forbidden(
				`kanban: creating a Private session in ${container} needs Admin there (pass shared: true instead)`,
				{
					message: messages.message("errCannotMakeSession"),
				},
			);
		}
		return container;
	}

	// Agent caller (already holds `write` on the board):
	// Allowed in their own project/parent container, in the board's own container, or wherever they have explicit Make.
	const allowedForAgent =
		hasDirectMake ||
		(callerParent !== null && container === callerParent) ||
		(boardHomeContainer !== null && container === boardHomeContainer);

	if (!allowedForAgent) {
		throw forbidden(
			`kanban: agents on this board may spawn sessions in their own project/workspace or the board's workspace, not in ${container} (omit workspace to spawn in the default project)`,
			{
				message: messages.message("errCannotMakeSession"),
			},
		);
	}
	if (!shared && !answer?.ticks.includes("share")) {
		throw forbidden(
			`kanban: creating a Private session in ${container} requires Admin there; omit shared or pass shared: true`,
			{
				message: messages.message("errCannotMakeSession"),
			},
		);
	}
	return container;
}

/**
 * Verifies an explicit `location` passed on `target.kind === "spawn"` is allowed for `caller` on its machine.
 * - For a person, checks `use` on the machine at `container` (same as `startLocation`).
 * - For an agent, checks `work` on the machine in the agent's own session (since normal project session agents hold
 *   `work` on machines through their session rather than having a role row on the parent project workspace).
 */
export async function assertCanUseSpawnLocation(
	things: Reference<typeof Things>,
	caller: Caller,
	container: WorkspaceId,
	location: LocationChoiceInputOrNull | undefined,
	root: Ctx<PiRoamPrincipal>,
): Promise<void> {
	if (caller.kind === "server" || location === undefined || location === null) return;
	const machine = location.kind === "folder" ? location.location.machine : location.machine;
	const checkAt = caller.kind === "agent" ? caller.session : container;
	const answer = await machineAnswer(things, checkAt, machine, caller, root);
	checkMachine(machine, caller, answer);
}

/**
 * Ensures `targetSession`'s agent has `write` access to `board` so it can read, move, and comment on its delegated card.
 * Returns `true` if a direct thing-level role row was written outside `targetSession` (which causes Pi Roam's access
 * layer to mark `targetSession` Private via `closeOutside`).
 *
 * Importantly, if `board` lives in a workspace above `targetSession` (like its Project or Global) and is NOT hidden
 * along the path, `targetSession` ALREADY inherits `Participant` (`write`) via `answerOf(targetSession, board)` and
 * NO role row is written — so `targetSession` stays cleanly shared (`private: false`).
 */
export async function ensureAssigneeBoardAccess(
	things: Reference<typeof Things>,
	board: BoardId,
	boardHome: WorkspaceId,
	targetSession: SessionId,
	root: Ctx<PiRoamPrincipal>,
): Promise<boolean> {
	const key = callerKeyOf({ kind: "agent", session: targetSession });
	const [atTarget, atHome] = await Promise.all([
		things.answerOf({ workspace: targetSession, thing: board, callerKey: key }, root),
		things.answerOf({ workspace: boardHome, thing: board, callerKey: key }, root),
	]);
	if (atTarget?.ticks.includes("write") || atHome?.ticks.includes("write")) return false;

	try {
		const homePlace = await root.get(Workspace, { workspace: boardHome });
		try {
			const share = withTicks(homePlace, "share");
			if (share !== undefined) {
				await share.setRole(
					{
						thing: board,
						party: { kind: "agent", session: targetSession },
						role: "participant",
					},
					root,
				);
				return true;
			}
		} finally {
			homePlace.release();
		}
	} catch {
		// Best-effort: if the board's place doesn't accept a thing role row, ignore.
	}
	return false;
}

/** Formats the delegation message delivered to the assigned agent session. */
function formatDelegationPrompt(args: {
	readonly board: BoardId;
	readonly boardName: string;
	readonly card: KanbanCard;
	readonly columnName: string;
	readonly instructions?: string;
	readonly pm?: BoardPm | null;
}): string {
	const { board, boardName, card, columnName, instructions, pm } = args;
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
	if (pm !== undefined && pm !== null && pm.session !== card.assignee?.session) {
		const pmName = pm.label || pm.session;
		lines.push(`- Board PM: ${pmName} (${pm.session})`);
	}
	if (card.description.trim().length > 0) {
		lines.push("", "Description:", card.description.trim());
	}
	if (instructions && instructions.trim().length > 0) {
		lines.push("", "Instructions:", instructions.trim());
	}
	const pmHint =
		pm !== undefined && pm !== null && pm.session !== card.assignee?.session
			? " The board's PM is notified automatically whenever you move this card, comment on it, or mark it blocked."
			: "";
	lines.push(
		"",
		`Use the Kanban tools (\`${agentTool(BoardKind.name, "read")}\`, \`${agentTool(BoardKind.name, "move_card")}\`, ` +
			`\`${agentTool(BoardKind.name, "comment")}\`, \`${agentTool(BoardKind.name, "update_card")}\`) ` +
			`to update your progress on this card as you work.${pmHint}`,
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
export async function boardNameOf(board: BoardId, root: Ctx<PiRoamPrincipal>): Promise<string> {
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
 * updates the card's assignee (and optional column), ensures the assigned session can write the board,
 * and optionally notifies the session.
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
	const wantNotify = input.notify ?? true;
	const { card: existingCard } = await store.readCard({ board, cardId: input.cardId }, ctx);
	const { columns } = await store.readBoard({ board, includeArchived: true }, ctx);

	const boardHome = await host.root((root) => boardHomeOf(board, workspace, root), ctx);

	let targetSession: SessionId;
	let sessionName: string;
	let spawned = false;
	let skipSelfNotify = false;

	if (input.target.kind === "existing") {
		const chosenSession = input.target.session;
		const isSelf = caller.kind === "agent" && caller.session === chosenSession;
		const checked = await host.root(async (root) => {
			const live = await readLiveSession(chosenSession, root);
			if (live === undefined) {
				throw invalid("args", `kanban: session ${chosenSession} is archived, removed, or not found`, {
					message: messages.message("errSessionGone"),
				});
			}
			const check: MessageCheck = isSelf ? { ok: true } : await checkCallerMessageSession(caller, live, store, root);
			if (wantNotify && !check.ok) {
				throw forbidden(check.reason, { message: messages.message("errCannotSend") });
			}
			if (!isSelf) {
				const things = await root.get(Things, {});
				const madePrivateByRole = await ensureAssigneeBoardAccess(things, board, boardHome, live.session, root);
				// If granting board access flipped an already-shared session to Private via Roam's `closeOutside`,
				// re-open its A2A inbox while Private so peers in the same network can still communicate with it.
				if (madePrivateByRole && !live.isPrivate) {
					try {
						await setSessionInbox(live.session, "open", root);
						await store.markInboxOpen({ session: live.session }, root);
					} catch {
						// Agent-to-agent plugin may be off.
					}
				}
			}
			return live;
		}, ctx);
		targetSession = checked.session;
		sessionName = checked.name;
		skipSelfNotify = isSelf;
	} else {
		const target = input.target;
		const shared = target.shared ?? true;
		const desiredName = (target.name ?? existingCard.title).trim().slice(0, 200) || "Delegated task";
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
			// Use plugin identity for agent-initiated spawns so `SessionWorkspace`'s `startLocation` runs as trusted
			// server code and inherits the project's configured folder & machine defaults (or places an explicit
			// `location` validated above) instead of failing the agent's parent-level machine check.
			const by =
				caller.kind === "person"
					? ({ kind: "person", person: caller.person } as const)
					: ({ kind: "plugin", plugin: kanbanPlugin.name, name: "Kanban" } as const);

			// If no explicit model was supplied and the container's SessionDefaults has no default model,
			// fall back to the calling session's model so the spawned session can run right away.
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
			// Grant board access BEFORE opening the A2A inbox: if the board lives outside the spawned session's
			// ancestor path (e.g. inside an orchestrator session), adding a thing role row flips `newSession` to
			// Private (`closeOutside`), which would otherwise invalidate an inbox set while shared! Setting the
			// inbox afterwards records `whilePrivate` accurately so A2A messaging stays open for peers.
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

	if (wantNotify && skipSelfNotify) {
		note = "Assigned to your own session (skipped self-notification).";
	} else if (wantNotify) {
		const columnName = columns.find((c) => c.id === assignedCard.columnId)?.name ?? "";
		const [boardName, boardPm] = await Promise.all([
			host.root((root) => boardNameOf(board, root), ctx),
			store.readPm({ board }, ctx),
		]);
		const text = formatDelegationPrompt({
			board,
			boardName,
			card: assignedCard,
			columnName,
			instructions: input.instructions,
			pm: boardPm,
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
					boardWorkspace: boardHome,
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

	const { boardName, boardHome } = await host.root(async (root) => {
		const live = await readLiveSession(targetSession, root);
		if (live === undefined) {
			throw invalid("args", `kanban: session ${targetSession} is archived, removed, or not found`, {
				message: messages.message("errSessionGone"),
			});
		}
		const check = await checkCallerMessageSession(caller, live, store, root);
		if (!check.ok) {
			throw forbidden(check.reason, {
				message: messages.message("errCannotSend"),
			});
		}
		return {
			boardName: await boardNameOf(board, root),
			boardHome: await boardHomeOf(board, workspace, root),
		};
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
			boardWorkspace: boardHome,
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
