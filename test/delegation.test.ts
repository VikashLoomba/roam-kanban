// End-to-end tests against a real Pi Roam server (`testServer` + `testHarness` + faux model):
// verifies agent Kanban tools, delegation to an existing Roam session, spawning a plain new Roam session,
// live assignee status inspection, follow-up messaging, and @-mention expansion.
import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	callerKeyOf,
	BACKGROUND_CONTEXT as context,
	type FolderPath,
	idOf,
	sessionOf,
	ThingsList,
	until,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { makeThing, makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner as machineOwner,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { BoardKind } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PLUGIN_FILE = /\.(tsx?|css|json)$/;

/** Stages the plugin's source files into a temp folder outside `node_modules` so `testServer` doesn't see `node_modules/@earendil-works/pi-roam/plugins` inside it. */
async function stagePlugin(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "kanban-plugin-"));
	for (const entry of await readdir(ROOT)) {
		if (PLUGIN_FILE.test(entry)) {
			await cp(join(ROOT, entry), join(dir, entry));
		}
	}
	return dir;
}

function parseScriptJson(text: string): Record<string, unknown> {
	const start = text.indexOf("{");
	assert.ok(start >= 0, `expected JSON object in tool output, got:\n${text}`);
	return JSON.parse(text.slice(start)) as Record<string, unknown>;
}

describe("Kanban agent tools & session delegation", () => {
	let stagedDir: string;
	let t: TestServer;
	let h: TestHarness;

	beforeEach(async () => {
		stagedDir = await stagePlugin();
		t = await testServer({ plugins: [stagedDir, TEST_MODEL_PROVIDER] }, context);
		h = await testHarness(t, { plugins: [stagedDir] }, context);
	});

	afterEach(async () => {
		try {
			await h?.close(context);
		} finally {
			try {
				await t?.close(context);
			} finally {
				if (stagedDir) await rm(stagedDir, { recursive: true, force: true });
			}
		}
	});

	it("lets an agent create a board, add/update/move/comment on cards, and filter reads", async () => {
		h.respond([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							const { board } = await tools.vikash__kanban__board__make({ name: "Sprint 1" });
							const initial = await tools.vikash__kanban__board__read({ board });
							const todo = initial.columns.find((c) => c.name === "Todo");
							const doing = initial.columns.find((c) => c.name === "In Progress");
							const { card } = await tools.vikash__kanban__board__add_card({
								board,
								columnId: todo.id,
								title: "Write API docs",
								priority: "high",
								labels: ["docs"],
							});
							await tools.vikash__kanban__board__move_card({ board, cardId: card.id, columnId: doing.id });
							await tools.vikash__kanban__board__update_card({
								board,
								cardId: card.id,
								blocked: true,
								blockedReason: "Need examples",
							});
							await tools.vikash__kanban__board__comment({
								board,
								cardId: card.id,
								body: "Drafted outline, waiting for examples.",
							});
							const blockedOnly = await tools.vikash__kanban__board__read({ board, blockedOnly: true });
							const detail = await tools.vikash__kanban__board__read_card({ board, cardId: card.id });
							return {
								board,
								columnCount: initial.columns.length,
								blockedCount: blockedOnly.cards.length,
								columnId: detail.card.columnId,
								expectedColumnId: doing.id,
								blockedReason: detail.card.blockedReason,
								comments: detail.comments.map((c) => c.body),
							};
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Board updated.")]),
		]);

		const run = await h.ask("Create a Sprint 1 board and track Write API docs.", context);
		assert.equal(run.status, "done");

		const out = parseScriptJson(h.results()[0]!.text);
		assert.equal(out.columnCount, 5);
		assert.equal(out.blockedCount, 1);
		assert.equal(out.columnId, out.expectedColumnId);
		assert.equal(out.blockedReason, "Need examples");
		assert.deepEqual(out.comments, ["Drafted outline, waiting for examples."]);
	});

	it("delegates a card to an existing Roam session, checks status, and sends follow-up messages", async () => {
		const owner = await machineOwner(t, context);
		const pi = await t.host.root(async (root) => (await root.get(Things, {})).pi({}, root), context);
		const provider = await testModelProvider(
			t,
			{
				workspace: pi,
				by: owner,
				script: ["Understood, starting on the delegated card now!", "Done with follow-up!"],
			},
			context,
		);
		const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;

		// Create a target worker session and a shared Kanban board in Pi
		const { workerSession, board } = await t.host.root(async (root) => {
			const things = await root.get(Things, {});
			const by = { kind: "person", person: owner.person } as const;
			const madeSession = await makeWorkspace(
				things,
				SessionWorkspace,
				{ workspace: pi, name: "Backend Worker", input: { model, shared: true }, by },
				root,
			);
			const madeBoard = await makeThing(
				things,
				BoardKind,
				{ workspace: pi, name: "Engineering", input: {}, by },
				root,
			);
			return { workerSession: sessionOf(madeSession.workspace), board: madeBoard.thing };
		}, context);

		// Give the orchestrator session's agent Editor role at Pi so it can see & write the shared board
		await t.host.root(async (root) => {
			const place = await root.get(Workspace, { workspace: pi });
			await place.setRole!({ party: { kind: "agent", session: h.session }, role: "editor" }, root);
			place.release();
		}, context);

		h.respond([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							const board = ${JSON.stringify(board)};
							const targetSession = ${JSON.stringify(workerSession)};
							const { sessions } = await tools.vikash__kanban__board__sessions({ board });
							const found = sessions.find((s) => s.session === targetSession);
							const snap = await tools.vikash__kanban__board__read({ board });
							const inProgress = snap.columns.find((c) => c.name === "In Progress");
							const { card } = await tools.vikash__kanban__board__add_card({
								board,
								title: "Fix login timeout",
								description: "Investigate token refresh race.",
								priority: "urgent",
							});
							const delegated = await tools.vikash__kanban__board__delegate({
								board,
								cardId: card.id,
								target: { kind: "existing", session: targetSession },
								instructions: "Please check refresh logic and report back on this card.",
								moveToColumnId: inProgress.id,
								notify: true,
							});
							const nudged = await tools.vikash__kanban__board__notify({
								board,
								cardId: card.id,
								message: "Also verify mobile token expiry.",
								recordAsComment: true,
							});
							const status = await tools.vikash__kanban__board__assignee_status({
								board,
								cardId: card.id,
								entries: 5,
							});
							const detail = await tools.vikash__kanban__board__read_card({ board, cardId: card.id });
							return {
								foundName: found?.name ?? null,
								foundCanMessage: found?.canMessage ?? false,
								delegatedSession: delegated.session,
								delegatedNotified: delegated.notified,
								delegatedSpawned: delegated.spawned,
								movedToInProgress: delegated.card.columnId === inProgress.id,
								nudgedSession: nudged.session,
								commentCount: detail.comments.length,
								statusKind: status.kind,
								statusName: status.kind === "live" ? status.name : null,
							};
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Delegated to Backend Worker.")]),
		]);

		const run = await h.ask("Delegate Fix login timeout to Backend Worker.", context);
		assert.equal(run.status, "done");

		const out = parseScriptJson(h.results()[0]!.text);
		assert.equal(out.foundName, "Backend Worker");
		assert.equal(out.foundCanMessage, true);
		assert.equal(out.delegatedSession, workerSession);
		assert.equal(out.delegatedNotified, true);
		assert.equal(out.delegatedSpawned, false);
		assert.equal(out.movedToInProgress, true);
		assert.equal(out.nudgedSession, workerSession);
		assert.equal(out.commentCount, 1);
		assert.equal(out.statusKind, "live");
		assert.equal(out.statusName, "Backend Worker");
	});

	it("delegates a card by spawning a plain new Roam session and unassigning cleanly", async () => {
		const owner = await machineOwner(t, context);
		const pi = await t.host.root(async (root) => (await root.get(Things, {})).pi({}, root), context);
		const provider = await testModelProvider(
			t,
			{ workspace: pi, by: owner, script: ["Picked up the spawned task!"] },
			context,
		);
		const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;

		// Give the orchestrator session's agent Editor role in Pi so it can spawn sessions in Pi
		await t.host.root(async (root) => {
			const place = await root.get(Workspace, { workspace: pi });
			await place.setRole!({ party: { kind: "agent", session: h.session }, role: "editor" }, root);
			place.release();
		}, context);

		h.respond([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							const pi = ${JSON.stringify(pi)};
							const model = ${JSON.stringify(model)};
							const { board } = await tools.vikash__kanban__board__make({ workspace: pi, name: "Launch" });
							const { card } = await tools.vikash__kanban__board__add_card({
								board,
								title: "Audit dependencies",
							});
							const delegated = await tools.vikash__kanban__board__delegate({
								board,
								cardId: card.id,
								target: {
									kind: "spawn",
									workspace: pi,
									name: "Deps Auditor",
									model,
									shared: true,
								},
								instructions: "Check for outdated packages.",
								notify: true,
							});
							const status = await tools.vikash__kanban__board__assignee_status({
								board,
								cardId: card.id,
							});
							const { card: afterUnassign } = await tools.vikash__kanban__board__unassign({
								board,
								cardId: card.id,
							});
							return {
								spawned: delegated.spawned,
								notified: delegated.notified,
								sessionName: delegated.sessionName,
								statusKind: status.kind,
								assigneeAfterUnassign: afterUnassign.assignee,
							};
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Spawned session and assigned.")]),
		]);

		const run = await h.ask("Spawn a new session to audit dependencies.", context);
		assert.equal(run.status, "done");

		const out = parseScriptJson(h.results()[0]!.text);
		assert.equal(out.spawned, true);
		assert.equal(out.notified, true);
		assert.equal(out.sessionName, "Deps Auditor");
		assert.equal(out.statusKind, "live");
		assert.equal(out.assigneeAfterUnassign, null);
	});

	it("lets an ordinary agent inside a Project (with NO role on the project) delegate & spawn sessions inheriting the project folder", async () => {
		const owner = await machineOwner(t, context);
		const pi = await t.host.root(async (root) => (await root.get(Things, {})).pi({}, root), context);
		const provider = await testModelProvider(
			t,
			{ workspace: pi, by: owner, script: ["Working in acme-app now!"] },
			context,
		);
		const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;

		const projectDir = ids.folder(await mkdtemp(join(tmpdir(), "acme-app-proj-"))) as FolderPath;
		const otherDir = ids.folder(await mkdtemp(join(tmpdir(), "other-proj-"))) as FolderPath;

		try {
			const { acmeApp, otherProject, projectBoard } = await t.host.root(async (root) => {
				const things = await root.get(Things, {});
				const by = { kind: "person", person: owner.person } as const;
				const madeProject = await makeWorkspace(
					things,
					Project,
					{ workspace: pi, name: "acme-app", input: { folder: projectDir, model }, by },
					root,
				);
				const madeOther = await makeWorkspace(
					things,
					Project,
					{ workspace: pi, name: "other-project", input: { folder: otherDir, model }, by },
					root,
				);
				// Move the test harness's session into acme-app WITHOUT granting any role on acme-app or Pi.
				const rootPlace = await root.get(Workspace, { workspace: pi });
				await withTicks(rootPlace, "move")!.moveWorkspace(
					{ workspace: h.session, to: madeProject.workspace },
					root,
				);
				rootPlace.release();

				const madeBoard = await makeThing(
					things,
					BoardKind,
					{ workspace: madeProject.workspace, name: "acme-app Board", input: {}, by },
					root,
				);
				return {
					acmeApp: madeProject.workspace,
					otherProject: madeOther.workspace,
					projectBoard: madeBoard.thing,
				};
			}, context);

			// Confirm the session agent truly has NO role on acme-app itself.
			const roleOnProject = await t.host.root(async (root) => {
				const things = await root.get(Things, {});
				return things.answerOf(
					{
						workspace: acmeApp,
						thing: acmeApp,
						callerKey: callerKeyOf({ kind: "agent", session: h.session }),
					},
					root,
				);
			}, context);
			assert.equal(roleOnProject, null, "normal project session agents have no role on the project itself");

			h.respond([
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: `
								const board = ${JSON.stringify(projectBoard)};
								const acmeApp = ${JSON.stringify(acmeApp)};
								const otherProject = ${JSON.stringify(otherProject)};
								const selfSession = ${JSON.stringify(h.session)};

								// 1. Spawn omitting workspace -> defaults to acme-app
								const { card: c1 } = await tools.vikash__kanban__board__add_card({ board, title: "Build API client" });
								const d1 = await tools.vikash__kanban__board__delegate({
									board,
									cardId: c1.id,
									target: { kind: "spawn", name: "API Client Worker" },
									instructions: "Implement WebSocket transport.",
								});

								// 2. Spawn passing acme-app explicitly -> allowed
								const { card: c2 } = await tools.vikash__kanban__board__add_card({ board, title: "Write tests" });
								const d2 = await tools.vikash__kanban__board__delegate({
									board,
									cardId: c2.id,
									target: { kind: "spawn", workspace: acmeApp, name: "Test Worker" },
								});

								// 3. Self-assign via existing -> succeeds cleanly without self-notification error
								const { card: c3 } = await tools.vikash__kanban__board__add_card({ board, title: "Coordinate tasks" });
								const d3 = await tools.vikash__kanban__board__delegate({
									board,
									cardId: c3.id,
									target: { kind: "existing", session: selfSession },
								});

								// 4. Spawn in unrelated project -> must be refused
								let otherError = null;
								try {
									await tools.vikash__kanban__board__delegate({
										board,
										cardId: c3.id,
										target: { kind: "spawn", workspace: otherProject, name: "Escape" },
									});
								} catch (err) {
									otherError = String(err?.message ?? err);
								}

								// 5. Board created inside agent's own session -> spawned worker gets board write access
								const { board: localBoard } = await tools.vikash__kanban__board__make({ name: "Local Plan" });
								const { card: cLocal } = await tools.vikash__kanban__board__add_card({ board: localBoard, title: "Subtask" });
								const dLocal = await tools.vikash__kanban__board__delegate({
									board: localBoard,
									cardId: cLocal.id,
									target: { kind: "spawn", name: "Local Helper" },
								});

								// 6. Sibling sessions in acme-app appear in sessions()
								const { sessions } = await tools.vikash__kanban__board__sessions({ board });

								return {
									d1: { session: d1.session, spawned: d1.spawned, notified: d1.notified },
									d2: { session: d2.session, spawned: d2.spawned, notified: d2.notified },
									d3: { session: d3.session, notified: d3.notified, note: d3.note ?? null },
									otherError,
									localBoard,
									dLocalSession: dLocal.session,
									listedIds: sessions.map((s) => s.session),
								};
							`,
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxText("All project delegations succeeded.")]),
			]);

			const run = await h.ask("Delegate work inside acme-app.", context);
			assert.equal(run.status, "done");

			const out = parseScriptJson(h.results()[0]!.text) as {
				d1: { session: string; spawned: boolean; notified: boolean };
				d2: { session: string; spawned: boolean; notified: boolean };
				d3: { session: string; notified: boolean; note: string | null };
				otherError: string | null;
				localBoard: string;
				dLocalSession: string;
				listedIds: string[];
			};

			assert.equal(out.d1.spawned, true);
			assert.equal(out.d1.notified, true);
			assert.equal(out.d2.spawned, true);
			assert.equal(out.d2.notified, true);
			assert.equal(out.d3.session, h.session);
			assert.equal(out.d3.notified, false);
			assert.ok(out.otherError?.includes("not in"), `expected refusal, got: ${out.otherError}`);
			assert.ok(out.listedIds.includes(out.d1.session));
			assert.ok(out.listedIds.includes(out.d2.session));

			// Verify spawned session d1 lives under acme-app AND inherited acme-app's folder & model!
			const spawnedDetails = await t.host.root(async (root) => {
				const place = await root.get(Workspace, {
					workspace: out.d1.session as import("@earendil-works/pi-roam/v1").WorkspaceId,
				});
				const info = await until(place.info, () => true, root);
				place.release();

				const agentList = await root.get(ThingsList, {
					workspace: out.d1.session as import("@earendil-works/pi-roam/v1").WorkspaceId,
					kind: AgentKind.name,
					from: "here",
				});
				const watched = await agentList.list.watch(root);
				const agentRow = watched.value.rows[0]!;
				await watched.stop();
				agentList.release();

				const agent = await root.get(AgentKind.contract, {
					workspace: out.d1.session as import("@earendil-works/pi-roam/v1").WorkspaceId,
					thing: idOf(AgentKind, agentRow)!,
				});
				const location = await until(agent.location, () => true, root);
				const agentModel = await until(agent.model, () => true, root);
				agent.release();

				const things = await root.get(Things, {});
				const localBoardGrant = await things.answerOf(
					{
						workspace: h.session,
						thing: out.localBoard as import("@earendil-works/pi-roam/v1").ThingId,
						callerKey: callerKeyOf({
							kind: "agent",
							session: out.dLocalSession as import("@earendil-works/pi-roam/v1").SessionId,
						}),
					},
					root,
				);
				return { parent: info.parent, location, agentModel, localBoardTicks: localBoardGrant?.ticks ?? [] };
			}, context);

			assert.equal(spawnedDetails.parent, acmeApp);
			assert.equal(spawnedDetails.location?.folder, projectDir);
			assert.equal(spawnedDetails.agentModel?.model, "faux-1");
			assert.ok(
				spawnedDetails.localBoardTicks.includes("write"),
				`spawned helper must have write access on session-local board, got: ${JSON.stringify(spawnedDetails.localBoardTicks)}`,
			);
		} finally {
			await rm(projectDir, { recursive: true, force: true });
			await rm(otherDir, { recursive: true, force: true });
		}
	});

	it("passes optional location on spawn (folder, scratch, null) and preserves shared / A2A messaging", async () => {
		const owner = await machineOwner(t, context);
		const pi = await t.host.root(async (root) => (await root.get(Things, {})).pi({}, root), context);
		const provider = await testModelProvider(
			t,
			{ workspace: pi, by: owner, script: ["Working in custom worktree!", "Got follow-up!"] },
			context,
		);
		const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;

		const projectDir = ids.folder(await mkdtemp(join(tmpdir(), "kanban-proj-"))) as FolderPath;
		const worktreeDir = ids.folder(await mkdtemp(join(tmpdir(), "kanban-wt-"))) as FolderPath;

		try {
			const { projectWs, projectBoard, thisDevice } = await t.host.root(async (root) => {
				const things = await root.get(Things, {});
				const by = { kind: "person", person: owner.person } as const;
				const madeProject = await makeWorkspace(
					things,
					Project,
					{ workspace: pi, name: "acme-app", input: { folder: projectDir, model }, by },
					root,
				);
				const rootPlace = await root.get(Workspace, { workspace: pi });
				await withTicks(rootPlace, "move")!.moveWorkspace(
					{ workspace: h.session, to: madeProject.workspace },
					root,
				);
				rootPlace.release();

				const madeBoard = await makeThing(
					things,
					BoardKind,
					{ workspace: madeProject.workspace, name: "Project Board", input: {}, by },
					root,
				);
				const deviceRef = await root.get(OneThing, { kind: ThisDevice.name });
				const deviceId = await until(deviceRef.thing, (v) => v !== "", root);
				deviceRef.release();

				return {
					projectWs: madeProject.workspace,
					projectBoard: madeBoard.thing,
					thisDevice: deviceId,
				};
			}, context);

			h.respond([
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: `
								const projectBoard = ${JSON.stringify(projectBoard)};
								const machine = ${JSON.stringify(thisDevice)};
								const worktreeDir = ${JSON.stringify(worktreeDir)};

								// 1. Spawn on project board with explicit folder location + shared: true
								const { card: cFolder } = await tools.vikash__kanban__board__add_card({
									board: projectBoard,
									title: "Work in worktree",
								});
								const dFolder = await tools.vikash__kanban__board__delegate({
									board: projectBoard,
									cardId: cFolder.id,
									target: {
										kind: "spawn",
										name: "Worktree Worker",
										location: { kind: "folder", location: { machine, folder: worktreeDir } },
										shared: true,
									},
								});
								const statusFolder = await tools.vikash__kanban__board__assignee_status({
									board: projectBoard,
									cardId: cFolder.id,
								});

								// 2. Spawn on project board with scratch location
								const { card: cScratch } = await tools.vikash__kanban__board__add_card({
									board: projectBoard,
									title: "Work in scratch",
								});
								const dScratch = await tools.vikash__kanban__board__delegate({
									board: projectBoard,
									cardId: cScratch.id,
									target: {
										kind: "spawn",
										name: "Scratch Worker",
										location: { kind: "scratch", machine },
									},
								});

								// 3. Spawn on project board with location: null (scratch on This device)
								const { card: cNull } = await tools.vikash__kanban__board__add_card({
									board: projectBoard,
									title: "Work in null scratch",
								});
								const dNull = await tools.vikash__kanban__board__delegate({
									board: projectBoard,
									cardId: cNull.id,
									target: {
										kind: "spawn",
										name: "Null Location Worker",
										location: null,
									},
								});

								// 4. Spawn on a session-local board (which causes Roam's closeOutside to make the worker Private
								//    due to the outside board role row): verify notify + canMessage still work cleanly!
								const { board: localBoard } = await tools.vikash__kanban__board__make({ name: "Session Local Board" });
								const { card: cLocal } = await tools.vikash__kanban__board__add_card({
									board: localBoard,
									title: "Local worktree task",
								});
								const dLocal = await tools.vikash__kanban__board__delegate({
									board: localBoard,
									cardId: cLocal.id,
									target: {
										kind: "spawn",
										name: "Local Worktree Worker",
										location: { kind: "folder", location: { machine, folder: worktreeDir } },
										shared: true,
									},
								});
								const statusLocal = await tools.vikash__kanban__board__assignee_status({
									board: localBoard,
									cardId: cLocal.id,
								});
								const nudgedLocal = await tools.vikash__kanban__board__notify({
									board: localBoard,
									cardId: cLocal.id,
									message: "Follow-up after spawn on session-local board.",
								});

								return {
									folderSession: dFolder.session,
									folderStatus: statusFolder,
									scratchSession: dScratch.session,
									nullSession: dNull.session,
									localSession: dLocal.session,
									localStatus: statusLocal,
									nudgedLocalSession: nudgedLocal.session,
								};
							`,
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxText("Spawned with custom locations.")]),
			]);

			const run = await h.ask("Test spawn location and shared behavior.", context);
			assert.equal(run.status, "done");

			const out = parseScriptJson(h.results()[0]!.text) as {
				folderSession: string;
				folderStatus: { kind: string; isPrivate?: boolean; canMessage?: boolean };
				scratchSession: string;
				nullSession: string;
				localSession: string;
				localStatus: { kind: string; isPrivate?: boolean; canMessage?: boolean };
				nudgedLocalSession: string;
			};

			// Project-level board: spawned session stays genuinely shared (isPrivate === false) and messageable!
			assert.equal(out.folderStatus.kind, "live");
			assert.equal(
				out.folderStatus.isPrivate,
				false,
				"project-board spawned session with shared:true must not be Private",
			);
			assert.equal(out.folderStatus.canMessage, true);

			// Session-local board: Roam marks the worker Private due to outside thing role row,
			// but our opened inbox keeps canMessage === true and notify working!
			assert.equal(out.localStatus.kind, "live");
			assert.equal(out.localStatus.isPrivate, true);
			assert.equal(out.localStatus.canMessage, true);
			assert.equal(out.nudgedLocalSession, out.localSession);

			// Verify actual placed folders of all spawned sessions on the server
			const readSessionLocation = async (sessionId: string) =>
				t.host.root(async (root) => {
					const ws = sessionId as import("@earendil-works/pi-roam/v1").WorkspaceId;
					const place = await root.get(Workspace, { workspace: ws });
					const info = await until(place.info, () => true, root);
					place.release();

					const agentList = await root.get(ThingsList, { workspace: ws, kind: AgentKind.name, from: "here" });
					const watched = await agentList.list.watch(root);
					const agentRow = watched.value.rows[0]!;
					await watched.stop();
					agentList.release();

					const agent = await root.get(AgentKind.contract, {
						workspace: ws,
						thing: idOf(AgentKind, agentRow)!,
					});
					const loc = await until(agent.location, () => true, root);
					agent.release();
					return { parent: info.parent, isPrivate: info.present && info.private, location: loc };
				}, context);

			const folderInfo = await readSessionLocation(out.folderSession);
			assert.equal(folderInfo.parent, projectWs);
			assert.equal(folderInfo.isPrivate, false);
			assert.equal(folderInfo.location?.machine, thisDevice);
			assert.equal(folderInfo.location?.folder, worktreeDir);

			const scratchInfo = await readSessionLocation(out.scratchSession);
			assert.equal(scratchInfo.parent, projectWs);
			assert.equal(scratchInfo.location?.machine, thisDevice);
			assert.ok(
				scratchInfo.location?.folder &&
					scratchInfo.location.folder !== projectDir &&
					scratchInfo.location.folder.includes(out.scratchSession),
				`expected scratch folder containing session id, got: ${JSON.stringify(scratchInfo.location)}`,
			);

			const nullInfo = await readSessionLocation(out.nullSession);
			assert.equal(nullInfo.parent, projectWs);
			assert.equal(nullInfo.location?.machine, thisDevice);
			assert.ok(
				nullInfo.location?.folder &&
					nullInfo.location.folder !== projectDir &&
					nullInfo.location.folder.includes(out.nullSession),
				`expected null-location scratch folder on This device, got: ${JSON.stringify(nullInfo.location)}`,
			);
		} finally {
			await rm(projectDir, { recursive: true, force: true });
			await rm(worktreeDir, { recursive: true, force: true });
		}
	});
});
