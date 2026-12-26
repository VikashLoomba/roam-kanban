// End-to-end tests against a real Pi Roam server (`testServer` + `testHarness` + faux model):
// verifies agent Kanban tools, delegation to an existing Roam session, spawning a plain new Roam session,
// live assignee status inspection, follow-up messaging, and @-mention expansion.
import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, sessionOf, Workspace } from "@earendil-works/pi-roam/v1";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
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
});
