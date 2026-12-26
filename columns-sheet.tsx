// Column management sheet: add, rename, reorder, set WIP limits, and remove columns (with card migration target).
import { Button, Field, IconButton, Input } from "@earendil-works/elanor-react";
import {
	type Access,
	AddIcon,
	ArrowDownwardIcon,
	ArrowUpwardIcon,
	DeleteIcon,
	ErrorLine,
	SheetFrame,
	useAction,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { type FormEvent, useState } from "react";
import type { BoardKind, ColumnId, KanbanCard, KanbanColumn } from "./contract.ts";
import styles from "./kanban.module.css";
import { messages } from "./messages.ts";

type BoardManage = Access<typeof BoardKind.contract, "manage">;

/** Modal/drawer sheet for Editors to add, rename, reorder, set WIP limits, and remove columns. */
export function ColumnsSheet({
	columns,
	cards,
	manage,
	onClose,
}: {
	readonly columns: readonly KanbanColumn[];
	readonly cards: readonly KanbanCard[];
	readonly manage: BoardManage;
	readonly onClose: () => void;
}) {
	const { t } = useMessages(messages);
	const addAction = useAction(manage);
	const reorderAction = useAction(manage);
	const [newName, setNewName] = useState("");
	const [newWip, setNewWip] = useState("");

	const counts = new Map<ColumnId, number>();
	for (const card of cards) {
		counts.set(card.columnId, (counts.get(card.columnId) ?? 0) + 1);
	}

	const handleAdd = async (e: FormEvent) => {
		e.preventDefault();
		const trimmed = newName.trim();
		if (!trimmed) return;
		const parsedWip = newWip.trim() ? Number.parseInt(newWip.trim(), 10) : null;
		const wipLimit = parsedWip !== null && Number.isInteger(parsedWip) && parsedWip > 0 ? parsedWip : null;
		const res = await addAction.run((ctx) => manage.addColumn({ name: trimmed, wipLimit }, ctx));
		if (res.kind === "done") {
			setNewName("");
			setNewWip("");
		}
	};

	const handleMove = (index: number, delta: -1 | 1) => {
		const target = index + delta;
		if (target < 0 || target >= columns.length) return;
		const ids = columns.map((c) => c.id);
		const [moved] = ids.splice(index, 1);
		ids.splice(target, 0, moved!);
		void reorderAction.run((ctx) => manage.reorderColumns({ columnIds: ids }, ctx));
	};

	return (
		<SheetFrame title={t("columnsTitle")} onClose={onClose}>
			<div className={styles.sheetBody} data-kanban-columns-sheet="">
				{columns.map((col, idx) => (
					<ColumnRow
						key={col.id}
						column={col}
						otherColumns={columns.filter((c) => c.id !== col.id)}
						cardCount={counts.get(col.id) ?? 0}
						canMoveUp={idx > 0}
						canMoveDown={idx < columns.length - 1}
						canDelete={columns.length > 1}
						onMoveUp={() => handleMove(idx, -1)}
						onMoveDown={() => handleMove(idx, 1)}
						manage={manage}
					/>
				))}

				<ErrorLine text={reorderAction.error} />

				<form className={styles.sectionBox} onSubmit={(e) => void handleAdd(e)} data-kanban-add-column-form="">
					<span className={styles.sectionTitle}>{t("columnAdd")}</span>
					<div className={styles.columnEditorRow}>
						<div className={styles.columnEditorName}>
							<Input
								value={newName}
								onChange={(e) => setNewName(e.target.value)}
								placeholder={t("columnNamePlaceholder")}
								data-kanban-new-column-name=""
							/>
						</div>
						<div className={styles.columnEditorWip}>
							<Input
								value={newWip}
								onChange={(e) => setNewWip(e.target.value)}
								placeholder={t("columnWipLimit")}
								aria-label={t("columnWipLimit")}
							/>
						</div>
						<Button
							type="submit"
							hierarchy="primary"
							density="compact"
							iconStart={<AddIcon />}
							pending={addAction.pending}
							disabled={!newName.trim()}
							data-kanban-add-column-submit=""
						>
							{t("columnAdd")}
						</Button>
					</div>
					<ErrorLine text={addAction.error} />
				</form>
			</div>
		</SheetFrame>
	);
}

function ColumnRow({
	column,
	otherColumns,
	cardCount,
	canMoveUp,
	canMoveDown,
	canDelete,
	onMoveUp,
	onMoveDown,
	manage,
}: {
	readonly column: KanbanColumn;
	readonly otherColumns: readonly KanbanColumn[];
	readonly cardCount: number;
	readonly canMoveUp: boolean;
	readonly canMoveDown: boolean;
	readonly canDelete: boolean;
	readonly onMoveUp: () => void;
	readonly onMoveDown: () => void;
	readonly manage: BoardManage;
}) {
	const { t } = useMessages(messages);
	const saveAction = useAction(manage);
	const deleteAction = useAction(manage);
	const [name, setName] = useState(column.name);
	const [wip, setWip] = useState(column.wipLimit === null ? "" : String(column.wipLimit));
	const [moveTo, setMoveTo] = useState<string>(otherColumns[0]?.id ?? "");

	const dirty =
		name.trim() !== column.name || (wip.trim() === "" ? null : Number.parseInt(wip.trim(), 10)) !== column.wipLimit;

	const handleSave = () => {
		const trimmed = name.trim();
		if (!trimmed) return;
		const parsed = wip.trim() ? Number.parseInt(wip.trim(), 10) : null;
		const wipLimit = parsed !== null && Number.isInteger(parsed) && parsed > 0 ? parsed : null;
		void saveAction.run((ctx) => manage.updateColumn({ columnId: column.id, name: trimmed, wipLimit }, ctx));
	};

	const handleDelete = () => {
		const target = cardCount > 0 ? ((moveTo || otherColumns[0]?.id) as ColumnId | undefined) : undefined;
		void deleteAction.run((ctx) =>
			manage.deleteColumn(target ? { columnId: column.id, moveCardsTo: target } : { columnId: column.id }, ctx),
		);
	};

	return (
		<div className={styles.sectionBox} data-kanban-column-editor={column.id}>
			<div className={styles.columnEditorRow}>
				<div className={styles.cardMoveButtons}>
					<IconButton aria-label={t("cardMoveUp")} disabled={!canMoveUp} onClick={onMoveUp} density="compact">
						<ArrowUpwardIcon />
					</IconButton>
					<IconButton
						aria-label={t("cardMoveDown")}
						disabled={!canMoveDown}
						onClick={onMoveDown}
						density="compact"
					>
						<ArrowDownwardIcon />
					</IconButton>
				</div>
				<div className={styles.columnEditorName}>
					<Input value={name} onChange={(e) => setName(e.target.value)} aria-label={t("cardColumn")} />
				</div>
				<div className={styles.columnEditorWip}>
					<Input
						value={wip}
						onChange={(e) => setWip(e.target.value)}
						placeholder={t("columnWipNone")}
						aria-label={t("columnWipLimit")}
					/>
				</div>
				{dirty ? (
					<Button
						type="button"
						hierarchy="secondary"
						density="compact"
						pending={saveAction.pending}
						onClick={handleSave}
					>
						{t("cardSave")}
					</Button>
				) : null}
				{canDelete ? (
					<IconButton
						aria-label={t("columnDelete")}
						semantic="negative"
						density="compact"
						disabled={deleteAction.pending}
						onClick={handleDelete}
						data-kanban-delete-column={column.id}
					>
						<DeleteIcon />
					</IconButton>
				) : null}
			</div>

			{canDelete && cardCount > 0 && otherColumns.length > 0 ? (
				<Field.Root>
					<Field.Label>
						{t("columnMoveTo")} ({t("boardCardCount", cardCount)})
					</Field.Label>
					<select className={styles.select} value={moveTo} onChange={(e) => setMoveTo(e.target.value)}>
						{otherColumns.map((c) => (
							<option key={c.id} value={c.id}>
								{c.name}
							</option>
						))}
					</select>
				</Field.Root>
			) : null}

			<ErrorLine text={saveAction.error ?? deleteAction.error} />
		</div>
	);
}
