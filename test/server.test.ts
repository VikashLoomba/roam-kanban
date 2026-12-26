// Server tests for the Kanban board kind (`BoardKind`) and `KanbanStore`:
// default & custom columns, card CRUD, ordering, column management, comments, role ticks, reload & deletion.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer, refused, within } from "@earendil-works/pi-roam/v1/testing";
import { BoardKind, DEFAULT_COLUMNS } from "../contract.ts";
import { kanbanPlugin } from "../plugin.ts";
import kanbanServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let k: KindServer<typeof BoardKind>;
beforeEach(async () => {
	k = await kindServer({ name: kanbanPlugin.name, root: ROOT, server: kanbanServer }, BoardKind, context);
});
afterEach(() => k.close());

describe("Kanban board store & access rules", () => {
	it("initializes default columns on make and supports custom columns", async () => {
		const ann = await k.person("Ann");
		const defaultBoard = await k.thingIn(k.pi, "Default Board", {});
		const customBoard = await k.thingIn(k.pi, "Custom Board", { columns: ["Inbox", "Doing", "Shipped"] });

		await k.holding(ann, k.pi, defaultBoard, async (ref, ctx) => {
			const data = await ref.readBoard!({}, ctx);
			assert.deepEqual(
				data.columns.map((c) => c.name),
				[...DEFAULT_COLUMNS],
			);
			assert.equal(data.cards.length, 0);
		});

		await k.holding(ann, k.pi, customBoard, async (ref, ctx) => {
			const data = await ref.readBoard!({}, ctx);
			assert.deepEqual(
				data.columns.map((c) => c.name),
				["Inbox", "Doing", "Shipped"],
			);
		});
	});

	it("enforces Viewer (read), Participant (write cards), and Editor (manage columns) ticks", async () => {
		const viewerPerson = await k.person("Viewer");
		const participantPerson = await k.person("Participant");
		const editorPerson = await k.person("Editor");
		const board = await k.thingIn(k.pi, "Roles Board", {});

		await k.role(k.pi, board, { kind: "person", person: viewerPerson.person }, "viewer");
		await k.role(k.pi, board, { kind: "person", person: participantPerson.person }, "participant");
		await k.role(k.pi, board, { kind: "person", person: editorPerson.person }, "editor");

		await k.holding(viewerPerson, k.pi, board, async (ref, ctx) => {
			assert.ok(ref.readBoard !== undefined);
			assert.ok(ref.pm !== undefined);
			assert.equal(ref.addCard, undefined);
			assert.equal(ref.stopAssignee, undefined);
			assert.equal(ref.setPm, undefined);
			assert.equal(ref.addColumn, undefined);
			const snapshot = await ref.readBoard!({}, ctx);
			assert.equal(snapshot.columns.length, DEFAULT_COLUMNS.length);
		});

		await k.holding(participantPerson, k.pi, board, async (ref, ctx) => {
			assert.ok(ref.addCard !== undefined);
			assert.ok(ref.delegateCard !== undefined);
			assert.ok(ref.stopAssignee !== undefined);
			assert.equal(ref.setPm, undefined);
			assert.equal(ref.addColumn, undefined);
			const card = await ref.addCard!({ title: "Participant card" }, ctx);
			assert.equal(card.title, "Participant card");
		});

		await k.holding(editorPerson, k.pi, board, async (ref, ctx) => {
			assert.ok(ref.addColumn !== undefined);
			assert.ok(ref.setPm !== undefined);
			const col = await ref.addColumn!({ name: "QA", wipLimit: 3 }, ctx);
			assert.equal(col.name, "QA");
			assert.equal(col.wipLimit, 3);
		});
	});

	it("supports card CRUD, partial updates, moving/reordering, archiving, and comments", async () => {
		const ann = await k.person("Ann");
		const board = await k.thingIn(k.pi, "Work", {});

		await k.holding(ann, k.pi, board, async (ref, ctx) => {
			const initial = await ref.readBoard!({}, ctx);
			const backlog = initial.columns[0]!;
			const inProgress = initial.columns[2]!;

			const c1 = await ref.addCard!(
				{
					title: "Design schema",
					description: "Define Kanban tables",
					priority: "high",
					labels: ["backend", "schema", "backend"],
				},
				ctx,
			);
			assert.equal(c1.columnId, backlog.id);
			assert.equal(c1.position, 0);
			assert.deepEqual(c1.labels, ["backend", "schema"]);

			const c2 = await ref.addCard!({ title: "Build UI", columnId: backlog.id }, ctx);
			assert.equal(c2.position, 1);

			// Live state list updates
			await until(ref.cards!, (list) => list.rows.length === 2, within("two cards", ctx));

			// Move c2 before c1 in backlog
			const reordered = await ref.moveCard!({ cardId: c2.id, columnId: backlog.id, position: 0 }, ctx);
			assert.equal(reordered.position, 0);

			// Move c1 to In Progress
			const moved = await ref.moveCard!({ cardId: c1.id, columnId: inProgress.id }, ctx);
			assert.equal(moved.columnId, inProgress.id);
			assert.equal(moved.position, 0);

			// Partial update: block c1 without clobbering title or labels
			const blocked = await ref.updateCard!(
				{ cardId: c1.id, blocked: true, blockedReason: "Waiting for API key" },
				ctx,
			);
			assert.equal(blocked.title, "Design schema");
			assert.deepEqual(blocked.labels, ["backend", "schema"]);
			assert.equal(blocked.blocked, true);
			assert.equal(blocked.blockedReason, "Waiting for API key");

			// Comments increment commentCount and read back in order
			const comment1 = await ref.addComment!({ cardId: c1.id, body: "Started working on this" }, ctx);
			const comment2 = await ref.addComment!({ cardId: c1.id, body: "Schema draft ready" }, ctx);
			const detail = await ref.readCard!({ cardId: c1.id }, ctx);
			assert.equal(detail.card.commentCount, 2);
			assert.deepEqual(
				detail.comments.map((c) => c.id),
				[comment1.id, comment2.id],
			);

			// Archive hides from default readBoard, visible with includeArchived
			await ref.updateCard!({ cardId: c2.id, archived: true }, ctx);
			const active = await ref.readBoard!({}, ctx);
			assert.equal(active.cards.length, 1);
			const withArchived = await ref.readBoard!({ includeArchived: true }, ctx);
			assert.equal(withArchived.cards.length, 2);

			// Delete card removes it and its comments
			await ref.deleteCard!({ cardId: c1.id }, ctx);
			await refused(ref.readCard!({ cardId: c1.id }, ctx), "invalid", "errCardNotFound");
		});
	});

	it("manages columns: add, rename, WIP limit, reorder, and safe deletion with card migration", async () => {
		const ann = await k.person("Ann");
		const board = await k.thingIn(k.pi, "Columns", { columns: ["Todo", "Done"] });

		await k.holding(ann, k.pi, board, async (ref, ctx) => {
			const start = await ref.readBoard!({}, ctx);
			const [todo, done] = start.columns;

			const card = await ref.addCard!({ columnId: todo!.id, title: "Migrate me" }, ctx);

			// Deleting a non-empty column without moveCardsTo is refused
			await refused(ref.deleteColumn!({ columnId: todo!.id }, ctx), "invalid", "errColumnHasCards");

			// Adding a column and reordering
			const review = await ref.addColumn!({ name: "Review", wipLimit: 2 }, ctx);
			const reordered = await ref.reorderColumns!({ columnIds: [todo!.id, review.id, done!.id] }, ctx);
			assert.deepEqual(
				reordered.map((c) => c.name),
				["Todo", "Review", "Done"],
			);

			// Rename and clear WIP limit
			const updated = await ref.updateColumn!({ columnId: review.id, name: "In Review", wipLimit: null }, ctx);
			assert.equal(updated.name, "In Review");
			assert.equal(updated.wipLimit, null);

			// Delete todo and move its cards to review
			await ref.deleteColumn!({ columnId: todo!.id, moveCardsTo: review.id }, ctx);
			const after = await ref.readBoard!({}, ctx);
			assert.deepEqual(
				after.columns.map((c) => c.name),
				["In Review", "Done"],
			);
			const migrated = after.cards.find((c) => c.id === card.id);
			assert.equal(migrated?.columnId, review.id);

			// Delete down to 1 column, then refuse deleting the last column
			await ref.deleteColumn!({ columnId: done!.id }, ctx);
			await refused(ref.deleteColumn!({ columnId: review.id }, ctx), "invalid", "errColumnLast");
		});
	});

	it("survives server facet reload without losing data", async () => {
		const ann = await k.person("Ann");
		const board = await k.thingIn(k.pi, "Durable Board", {});

		let cardId = "";
		await k.holding(ann, k.pi, board, async (ref, ctx) => {
			const card = await ref.addCard!({ title: "Persisted card" }, ctx);
			cardId = card.id;
		});

		await k.reload();

		await k.holding(ann, k.pi, board, async (ref, ctx) => {
			const data = await ref.readBoard!({}, ctx);
			assert.equal(data.cards.length, 1);
			assert.equal(data.cards[0]?.id, cardId);
			assert.equal(data.cards[0]?.title, "Persisted card");
		});
	});
});
