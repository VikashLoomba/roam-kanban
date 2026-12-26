// The Kanban board thing view (`BoardView`): live columns, drag-and-drop + button card movement,
// search & filter toolbar, quick-add per column, live assigned session links, and detail/columns sheets.
import { Button, Chip, IconButton, Input } from "@earendil-works/elanor-react";
import {
	type Access,
	AddIcon,
	ChatBubbleIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	ErrorLine,
	SettingsIcon,
	SmartToyIcon,
	type ThingViewProps,
	useAction,
	useLinks,
	useMessages,
	useTargetNames,
	ViewColumn2Icon,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { type DragEvent, type FormEvent, memo, useMemo, useState } from "react";
import { BOARD_HOME, type BoardRouteState } from "./board-route.ts";
import { CardDetailSheet, CreateCardSheet, priorityLabelKey, prioritySemantic } from "./card-sheet.tsx";
import { ColumnsSheet } from "./columns-sheet.tsx";
import type { BoardKind, CardId, ColumnId, KanbanCard, Priority } from "./contract.ts";
import styles from "./kanban.module.css";
import { messages } from "./messages.ts";
import { PmSheet } from "./pm-sheet.tsx";

/** State members read by `BoardScreen` from the thing's hold. */
export const BOARD_READ = ["columns", "cards", "pm"] as const;

type BoardWrite = Access<typeof BoardKind.contract, "write">;

type QuickFilter = "all" | "unassigned" | "blocked";

/** The Kanban board view (`vikash.kanban.board`). */
export function BoardScreen({
	workspace,
	thing,
	held,
	route,
}: ThingViewProps<typeof BoardKind, typeof BOARD_READ, BoardRouteState>) {
	const { t } = useMessages(messages);
	const links = useLinks();
	const read = held.can.read;
	const write = held.can.write;
	const manage = held.can.manage;

	const columns = held.data.columns.rows;
	const allCards = held.data.cards.rows;
	const pm = held.data.pm ?? null;

	// Local UI state for search, filters, sheets, and drag-and-drop
	const [search, setSearch] = useState("");
	const [quickFilter, setQuickFilter] = useState<QuickFilter>("all");
	const [priorityFilter, setPriorityFilter] = useState<"all" | Priority>("all");
	const [showArchived, setShowArchived] = useState(false);
	const [creatingIn, setCreatingIn] = useState<ColumnId | null>(null);
	const [editingColumns, setEditingColumns] = useState(false);
	const [editingPm, setEditingPm] = useState(false);
	const [draggingCardId, setDraggingCardId] = useState<CardId | null>(null);
	const [dragOverColumnId, setDragOverColumnId] = useState<ColumnId | null>(null);

	const moveAction = useAction(write ?? held);

	// Resolve live names for every assigned session and the board's PM in one batched hold
	const assignedSessionIds = useMemo(() => {
		const ids = new Set<import("@earendil-works/pi-roam/v1").WorkspaceId>();
		if (pm !== null) ids.add(pm.session);
		for (const card of allCards) {
			if (card.assignee !== null) ids.add(card.assignee.session);
		}
		return [...ids];
	}, [allCards, pm]);
	const targetNames = useTargetNames(useMemo(() => ({ workspaces: assignedSessionIds }), [assignedSessionIds]));
	const pmLiveName = pm !== null ? (targetNames.workspaces.get(pm.session)?.name ?? pm.label) : undefined;

	const sortedColumns = useMemo(() => [...columns].sort((a, b) => a.position - b.position), [columns]);

	const filteredCards = useMemo(() => {
		const needle = search.trim().toLowerCase();
		return allCards.filter((card) => {
			if (!showArchived && card.archived) return false;
			if (quickFilter === "unassigned" && card.assignee !== null) return false;
			if (quickFilter === "blocked" && !card.blocked) return false;
			if (priorityFilter !== "all" && card.priority !== priorityFilter) return false;
			if (needle.length > 0) {
				const sessionName = card.assignee
					? (targetNames.workspaces.get(card.assignee.session)?.name ?? card.assignee.label).toLowerCase()
					: "";
				const matchesTitle = card.title.toLowerCase().includes(needle);
				const matchesDesc = card.description.toLowerCase().includes(needle);
				const matchesLabel = card.labels.some((l) => l.toLowerCase().includes(needle));
				const matchesAssignee = sessionName.includes(needle);
				if (!matchesTitle && !matchesDesc && !matchesLabel && !matchesAssignee) return false;
			}
			return true;
		});
	}, [allCards, priorityFilter, quickFilter, search, showArchived, targetNames.workspaces]);

	const cardsByColumn = useMemo(() => {
		const map = new Map<ColumnId, KanbanCard[]>();
		for (const col of sortedColumns) map.set(col.id, []);
		for (const card of filteredCards) {
			const list = map.get(card.columnId);
			if (list) list.push(card);
		}
		for (const list of map.values()) {
			list.sort((a, b) => a.position - b.position);
		}
		return map;
	}, [filteredCards, sortedColumns]);

	const routeCardId = route.value.kind === "card" ? route.value.cardId : undefined;
	const selectedCard = routeCardId !== undefined ? allCards.find((c) => c.id === routeCardId) : undefined;

	const openCard = (cardId: CardId) => route.go({ kind: "card", cardId });
	const closeCard = () => route.go(BOARD_HOME);

	const handleDropOnColumn = (targetColId: ColumnId, e: DragEvent<HTMLDivElement>) => {
		e.preventDefault();
		setDragOverColumnId(null);
		const droppedId = (e.dataTransfer.getData("text/x-kanban-card") || draggingCardId) as CardId | null;
		setDraggingCardId(null);
		if (!write || !droppedId) return;
		const existing = allCards.find((c) => c.id === droppedId);
		if (!existing || existing.columnId === targetColId) return;
		void moveAction.overlap((ctx) => write.moveCard({ cardId: droppedId, columnId: targetColId }, ctx));
	};

	const moveCardByStep = (card: KanbanCard, delta: -1 | 1) => {
		if (!write) return;
		const idx = sortedColumns.findIndex((c) => c.id === card.columnId);
		const target = sortedColumns[idx + delta];
		if (!target) return;
		void moveAction.overlap((ctx) => write.moveCard({ cardId: card.id, columnId: target.id }, ctx));
	};

	const archivedCount = useMemo(() => allCards.filter((c) => c.archived).length, [allCards]);

	if (read === undefined) return null;

	return (
		<div className={styles.boardView} data-kanban-board={thing} data-selectable="">
			{/* Toolbar */}
			<div className={styles.toolbar}>
				<div className={styles.toolbarGroup}>
					<div className={styles.searchWrap}>
						<Input
							value={search}
							onChange={(e) => setSearch(e.target.value)}
							placeholder={t("searchPlaceholder")}
							aria-label={t("searchPlaceholder")}
							data-kanban-search=""
						/>
					</div>

					<div className={styles.filterRow}>
						<Button
							type="button"
							density="compact"
							hierarchy={quickFilter === "all" ? "secondary" : "tertiary"}
							onClick={() => setQuickFilter("all")}
							data-kanban-filter="all"
						>
							{t("filterAll")}
						</Button>
						<Button
							type="button"
							density="compact"
							hierarchy={quickFilter === "unassigned" ? "secondary" : "tertiary"}
							onClick={() => setQuickFilter("unassigned")}
							data-kanban-filter="unassigned"
						>
							{t("filterUnassigned")}
						</Button>
						<Button
							type="button"
							density="compact"
							hierarchy={quickFilter === "blocked" ? "secondary" : "tertiary"}
							onClick={() => setQuickFilter("blocked")}
							data-kanban-filter="blocked"
						>
							{t("filterBlocked")}
						</Button>
						<select
							className={styles.select}
							style={{ width: "auto" }}
							value={priorityFilter}
							aria-label={t("cardPriority")}
							onChange={(e) => setPriorityFilter(e.target.value as "all" | Priority)}
							data-kanban-priority-filter=""
						>
							<option value="all">{t("filterPriorityAll")}</option>
							<option value="urgent">{t("priorityUrgent")}</option>
							<option value="high">{t("priorityHigh")}</option>
							<option value="normal">{t("priorityNormal")}</option>
							<option value="low">{t("priorityLow")}</option>
						</select>
						{archivedCount > 0 ? (
							<Button
								type="button"
								density="compact"
								hierarchy={showArchived ? "secondary" : "tertiary"}
								onClick={() => setShowArchived((v) => !v)}
								data-kanban-toggle-archived=""
							>
								{t("showArchived")} ({archivedCount})
							</Button>
						) : null}
					</div>
				</div>

				<div className={styles.toolbarGroup}>
					{pm !== null ? (
						<Button
							type="button"
							hierarchy="secondary"
							density="compact"
							iconStart={<SmartToyIcon />}
							onClick={() => setEditingPm(true)}
							data-kanban-pm-button={pm.session}
						>
							{pm.paused ? t("pmBadgePaused", pmLiveName || pm.session) : t("pmBadge", pmLiveName || pm.session)}
						</Button>
					) : manage ? (
						<Button
							type="button"
							hierarchy="tertiary"
							density="compact"
							iconStart={<SmartToyIcon />}
							onClick={() => setEditingPm(true)}
							data-kanban-assign-pm=""
						>
							{t("pmAssign")}
						</Button>
					) : null}
					{write && sortedColumns.length > 0 ? (
						<Button
							type="button"
							hierarchy="primary"
							density="compact"
							iconStart={<AddIcon />}
							onClick={() => setCreatingIn(sortedColumns[0]!.id)}
							data-kanban-new-card=""
						>
							{t("newCard")}
						</Button>
					) : (
						<Chip.Root variant="soft" density="compact">
							<Chip.Label>{t("readOnly")}</Chip.Label>
						</Chip.Root>
					)}
					{manage ? (
						<Button
							type="button"
							hierarchy="secondary"
							density="compact"
							iconStart={<ViewColumn2Icon />}
							onClick={() => setEditingColumns(true)}
							data-kanban-manage-columns=""
						>
							{t("manageColumns")}
						</Button>
					) : null}
					<IconButton
						aria-label={t("openSettings")}
						density="compact"
						onClick={() => links.open({ kind: "thing", workspace, thing }, { kind: "settings" })}
						data-kanban-open-settings=""
					>
						<SettingsIcon />
					</IconButton>
				</div>
			</div>

			<ErrorLine text={moveAction.error} />

			{/* Columns */}
			<div className={styles.columnsScroll} data-kanban-columns="">
				{sortedColumns.map((col, colIndex) => {
					const colCards = cardsByColumn.get(col.id) ?? [];
					const overWip = col.wipLimit !== null && colCards.length > col.wipLimit;
					return (
						<section
							key={col.id}
							className={styles.column}
							aria-label={col.name}
							data-kanban-column={col.id}
							data-kanban-column-name={col.name}
							data-drag-over={dragOverColumnId === col.id ? "true" : undefined}
						>
							<header className={styles.columnHeader}>
								<div className={styles.columnTitleRow}>
									<span className={styles.columnTitle}>{col.name}</span>
									<span className={styles.columnCount} data-over-wip={overWip ? "true" : undefined}>
										{col.wipLimit !== null
											? t("columnWipBadge", colCards.length, col.wipLimit)
											: colCards.length}
									</span>
								</div>
								{write ? (
									<IconButton
										aria-label={`${t("addCard")} (${col.name})`}
										density="compact"
										onClick={() => setCreatingIn(col.id)}
										data-kanban-col-add={col.id}
									>
										<AddIcon />
									</IconButton>
								) : null}
							</header>

							{/* biome-ignore lint/a11y/noStaticElementInteractions: HTML5 drag-and-drop drop zone for cards */}
							<div
								className={styles.columnBody}
								onDragOver={(e) => {
									if (!write) return;
									e.preventDefault();
									if (dragOverColumnId !== col.id) setDragOverColumnId(col.id);
								}}
								onDragLeave={(e) => {
									if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
										setDragOverColumnId((prev) => (prev === col.id ? null : prev));
									}
								}}
								onDrop={(e) => handleDropOnColumn(col.id, e)}
							>
								{colCards.length === 0 ? (
									<div className={styles.columnEmpty}>{t("emptyColumn")}</div>
								) : (
									colCards.map((card) => {
										const liveSessionName = card.assignee
											? (targetNames.workspaces.get(card.assignee.session)?.name ??
												card.assignee.label ??
												card.assignee.session)
											: undefined;
										const sessionHref = card.assignee
											? links.href({ kind: "workspace", workspace: card.assignee.session })
											: undefined;
										return (
											<CardTile
												key={card.id}
												card={card}
												canWrite={write !== undefined}
												canMoveLeft={colIndex > 0}
												canMoveRight={colIndex < sortedColumns.length - 1}
												dragging={draggingCardId === card.id}
												assigneeName={liveSessionName}
												assigneeHref={sessionHref}
												onOpen={() => openCard(card.id)}
												onMoveLeft={() => moveCardByStep(card, -1)}
												onMoveRight={() => moveCardByStep(card, 1)}
												onDragStart={(e) => {
													setDraggingCardId(card.id);
													e.dataTransfer.effectAllowed = "move";
													e.dataTransfer.setData("text/x-kanban-card", card.id);
												}}
												onDragEnd={() => {
													setDraggingCardId(null);
													setDragOverColumnId(null);
												}}
											/>
										);
									})
								)}
							</div>

							{write ? <QuickAddRow columnId={col.id} write={write} /> : null}
						</section>
					);
				})}
			</div>

			{/* Create Card Sheet */}
			{creatingIn !== null && write ? (
				<CreateCardSheet
					columns={sortedColumns}
					initialColumnId={creatingIn}
					write={write}
					onClose={() => setCreatingIn(null)}
				/>
			) : null}

			{/* Card Detail & Delegation Sheet */}
			{selectedCard !== undefined ? (
				<CardDetailSheet
					key={selectedCard.id}
					card={selectedCard}
					columns={sortedColumns}
					boardWorkspace={workspace}
					read={read}
					write={write}
					onClose={closeCard}
				/>
			) : null}

			{/* Manage Columns Sheet */}
			{editingColumns && manage ? (
				<ColumnsSheet
					columns={sortedColumns}
					cards={allCards}
					manage={manage}
					onClose={() => setEditingColumns(false)}
				/>
			) : null}

			{/* Project Manager Sheet */}
			{editingPm ? (
				<PmSheet
					workspace={workspace}
					pm={pm}
					pmLiveName={pmLiveName}
					read={read}
					manage={manage}
					onClose={() => setEditingPm(false)}
				/>
			) : null}
		</div>
	);
}

/** Inline quick-add input at the bottom of each column. */
function QuickAddRow({ columnId, write }: { readonly columnId: ColumnId; readonly write: BoardWrite }) {
	const { t } = useMessages(messages);
	const action = useAction(write);
	const [draft, setDraft] = useState("");

	const handleSubmit = async (e: FormEvent) => {
		e.preventDefault();
		const title = draft.trim();
		if (!title) return;
		const res = await action.run((ctx) => write.addCard({ columnId, title }, ctx));
		if (res.kind === "done") setDraft("");
	};

	return (
		<div className={styles.quickAdd}>
			<form className={styles.quickAddForm} onSubmit={(e) => void handleSubmit(e)}>
				<Input
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					placeholder={t("cardQuickAddPlaceholder")}
					aria-label={t("cardQuickAddPlaceholder")}
					disabled={action.pending}
					data-kanban-quick-add={columnId}
				/>
				<ErrorLine text={action.error} />
			</form>
		</div>
	);
}

/** One Kanban card tile inside a column. */
const CardTile = memo(function CardTile({
	card,
	canWrite,
	canMoveLeft,
	canMoveRight,
	dragging,
	assigneeName,
	assigneeHref,
	onOpen,
	onMoveLeft,
	onMoveRight,
	onDragStart,
	onDragEnd,
}: {
	readonly card: KanbanCard;
	readonly canWrite: boolean;
	readonly canMoveLeft: boolean;
	readonly canMoveRight: boolean;
	readonly dragging: boolean;
	readonly assigneeName: string | undefined;
	readonly assigneeHref: string | undefined;
	readonly onOpen: () => void;
	readonly onMoveLeft: () => void;
	readonly onMoveRight: () => void;
	readonly onDragStart: (e: DragEvent<HTMLElement>) => void;
	readonly onDragEnd: () => void;
}) {
	const { t } = useMessages(messages);
	const preview = card.description.trim();

	return (
		<article
			className={styles.card}
			draggable={canWrite}
			onDragStart={onDragStart}
			onDragEnd={onDragEnd}
			data-kanban-card={card.id}
			data-priority={card.priority}
			data-blocked={card.blocked ? "true" : undefined}
			data-dragging={dragging ? "true" : undefined}
			data-archived={card.archived ? "true" : undefined}
		>
			<div className={styles.cardHeader}>
				<button type="button" className={styles.cardTitleButton} onClick={onOpen} data-kanban-open-card={card.id}>
					{card.title}
				</button>
				{canWrite ? (
					<div className={styles.cardMoveButtons}>
						{canMoveLeft ? (
							<IconButton
								aria-label={t("cardMoveLeft")}
								density="compact"
								onClick={onMoveLeft}
								data-kanban-move-left={card.id}
							>
								<ChevronLeftIcon />
							</IconButton>
						) : null}
						{canMoveRight ? (
							<IconButton
								aria-label={t("cardMoveRight")}
								density="compact"
								onClick={onMoveRight}
								data-kanban-move-right={card.id}
							>
								<ChevronRightIcon />
							</IconButton>
						) : null}
					</div>
				) : null}
			</div>

			{preview ? <div className={styles.cardPreview}>{preview}</div> : null}

			{card.priority !== "normal" || card.blocked || card.labels.length > 0 ? (
				<div className={styles.cardMeta}>
					{card.blocked ? (
						<Chip.Root variant="soft" semantic="negative" density="compact">
							<Chip.Icon>
								<WarningIcon />
							</Chip.Icon>
							<Chip.Label>{card.blockedReason || t("cardBlocked")}</Chip.Label>
						</Chip.Root>
					) : null}
					{card.priority !== "normal" ? (
						<Chip.Root variant="soft" semantic={prioritySemantic(card.priority)} density="compact">
							<Chip.Label>{t(priorityLabelKey(card.priority))}</Chip.Label>
						</Chip.Root>
					) : null}
					{card.labels.map((label) => (
						<Chip.Root key={label} variant="outline" density="compact">
							<Chip.Label>{label}</Chip.Label>
						</Chip.Root>
					))}
				</div>
			) : null}

			<div className={styles.cardFoot}>
				{card.assignee !== null && assigneeHref ? (
					<a
						className={styles.cardAssigneeLink}
						href={assigneeHref}
						data-kanban-card-assignee={card.assignee.session}
					>
						<SmartToyIcon />
						<span>{assigneeName || card.assignee.session}</span>
					</a>
				) : (
					<span className={styles.mutedSmall}>{t("cardUnassigned")}</span>
				)}
				{card.commentCount > 0 ? (
					<span style={{ display: "inline-flex", alignItems: "center", gap: "0.2rem" }}>
						<ChatBubbleIcon />
						{card.commentCount}
					</span>
				) : null}
			</div>
		</article>
	);
});
