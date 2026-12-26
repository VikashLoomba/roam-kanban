// Card detail, creation, delegation, live agent status, direct messaging, and comments sheet.
import { Button, ButtonLink, Chip, Field, Input, Text, TextArea } from "@earendil-works/elanor-react";
import { PI_WORKSPACE, type SessionId, uuidv7, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	type Access,
	ConfirmSheet,
	DeleteIcon,
	ErrorLine,
	OpenInNewIcon,
	RefreshIcon,
	SheetFrame,
	SmartToyIcon,
	useAction,
	useLinks,
	useMessages,
	useRolePlaces,
} from "@earendil-works/pi-roam/v1/web";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import {
	type AssigneeStatus,
	type BoardKind,
	type ColumnId,
	type KanbanCard,
	type KanbanColumn,
	type KanbanComment,
	PRIORITIES,
	type Priority,
	type SessionOption,
} from "./contract.ts";
import styles from "./kanban.module.css";
import { messages } from "./messages.ts";

type BoardRead = Access<typeof BoardKind.contract, "read">;
type BoardWrite = Access<typeof BoardKind.contract, "write">;

export function priorityLabelKey(priority: Priority) {
	switch (priority) {
		case "low":
			return "priorityLow" as const;
		case "normal":
			return "priorityNormal" as const;
		case "high":
			return "priorityHigh" as const;
		case "urgent":
			return "priorityUrgent" as const;
	}
}

export function prioritySemantic(priority: Priority): "neutral" | "warning" | "negative" {
	switch (priority) {
		case "urgent":
			return "negative";
		case "high":
			return "warning";
		default:
			return "neutral";
	}
}

function formatTime(epoch: number): string {
	try {
		return new Date(epoch).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
	} catch {
		return "";
	}
}

/** Modal/drawer sheet to create a new card with full fields. */
export function CreateCardSheet({
	columns,
	initialColumnId,
	write,
	onClose,
}: {
	readonly columns: readonly KanbanColumn[];
	readonly initialColumnId: ColumnId;
	readonly write: BoardWrite;
	readonly onClose: () => void;
}) {
	const { t } = useMessages(messages);
	const action = useAction(write);
	const [title, setTitle] = useState("");
	const [description, setDescription] = useState("");
	const [columnId, setColumnId] = useState<ColumnId>(initialColumnId);
	const [priority, setPriority] = useState<Priority>("normal");
	const [labelsText, setLabelsText] = useState("");
	const [blocked, setBlocked] = useState(false);
	const [blockedReason, setBlockedReason] = useState("");
	const colSelectId = useId();
	const prioSelectId = useId();

	const handleSubmit = async (e: FormEvent) => {
		e.preventDefault();
		const trimmed = title.trim();
		if (!trimmed) return;
		const labels = labelsText
			.split(",")
			.map((l) => l.trim())
			.filter(Boolean);
		const res = await action.run((ctx) =>
			write.addCard(
				{
					columnId,
					title: trimmed,
					description,
					priority,
					labels,
					blocked,
					blockedReason: blocked ? blockedReason.trim() : "",
				},
				ctx,
			),
		);
		if (res.kind === "done") onClose();
	};

	return (
		<SheetFrame title={t("newCard")} onClose={onClose}>
			<form className={styles.sheetBody} onSubmit={(e) => void handleSubmit(e)} data-kanban-create-form="">
				<Field.Root>
					<Field.Label>{t("cardTitle")}</Field.Label>
					<Input
						autoFocus
						required
						value={title}
						onChange={(e) => setTitle(e.target.value)}
						placeholder={t("cardTitlePlaceholder")}
						data-kanban-card-title-input=""
					/>
				</Field.Root>

				<Field.Root>
					<Field.Label>{t("cardDescription")}</Field.Label>
					<TextArea
						rows={4}
						value={description}
						onChange={(e) => setDescription(e.target.value)}
						placeholder={t("cardDescriptionPlaceholder")}
						data-kanban-card-description-input=""
					/>
				</Field.Root>

				<div className={styles.fieldGrid}>
					<Field.Root>
						<Field.Label htmlFor={colSelectId}>{t("cardColumn")}</Field.Label>
						<select
							id={colSelectId}
							className={styles.select}
							value={columnId}
							onChange={(e) => setColumnId(e.target.value as ColumnId)}
							data-kanban-card-column-select=""
						>
							{columns.map((c) => (
								<option key={c.id} value={c.id}>
									{c.name}
								</option>
							))}
						</select>
					</Field.Root>

					<Field.Root>
						<Field.Label htmlFor={prioSelectId}>{t("cardPriority")}</Field.Label>
						<select
							id={prioSelectId}
							className={styles.select}
							value={priority}
							onChange={(e) => setPriority(e.target.value as Priority)}
							data-kanban-card-priority-select=""
						>
							{PRIORITIES.map((p) => (
								<option key={p} value={p}>
									{t(priorityLabelKey(p))}
								</option>
							))}
						</select>
					</Field.Root>
				</div>

				<Field.Root>
					<Field.Label>{t("cardLabels")}</Field.Label>
					<Input
						value={labelsText}
						onChange={(e) => setLabelsText(e.target.value)}
						placeholder={t("cardLabelsPlaceholder")}
					/>
				</Field.Root>

				<label className={styles.checkboxLabel}>
					<input type="checkbox" checked={blocked} onChange={(e) => setBlocked(e.target.checked)} />
					<span>{t("cardBlocked")}</span>
				</label>

				{blocked ? (
					<Field.Root>
						<Field.Label>{t("cardBlockedReason")}</Field.Label>
						<Input
							value={blockedReason}
							onChange={(e) => setBlockedReason(e.target.value)}
							placeholder={t("cardBlockedPlaceholder")}
						/>
					</Field.Root>
				) : null}

				<ErrorLine text={action.error} />

				<div className={styles.rowActionsEnd}>
					<Button type="button" hierarchy="tertiary" onClick={onClose}>
						{t("cancel")}
					</Button>
					<Button type="submit" hierarchy="primary" pending={action.pending} data-kanban-submit-card="">
						{t("cardCreate")}
					</Button>
				</div>
			</form>
		</SheetFrame>
	);
}

/** Modal/drawer sheet for inspecting/editing a card, delegating to agents, messaging the assignee, and posting comments. */
export function CardDetailSheet({
	card,
	columns,
	boardWorkspace,
	read,
	write,
	onClose,
}: {
	readonly card: KanbanCard;
	readonly columns: readonly KanbanColumn[];
	readonly boardWorkspace: WorkspaceId;
	readonly read: BoardRead;
	readonly write: BoardWrite | undefined;
	readonly onClose: () => void;
}) {
	const { t } = useMessages(messages);
	const links = useLinks();

	// Independent actions so saving card fields, loading comments, delegating, messaging, and commenting never collide.
	const saveAction = useAction(write ?? read);
	const loadAction = useAction(read);
	const statusAction = useAction(read);
	const commentAction = useAction(write ?? read);
	const delegateAction = useAction(write ?? read);
	const notifyAction = useAction(write ?? read);
	const archiveAction = useAction(write ?? read);

	// Editable fields synced when the card changes externally
	const [title, setTitle] = useState(card.title);
	const [description, setDescription] = useState(card.description);
	const [columnId, setColumnId] = useState<ColumnId>(card.columnId);
	const [priority, setPriority] = useState<Priority>(card.priority);
	const [labelsText, setLabelsText] = useState(card.labels.join(", "));
	const [blocked, setBlocked] = useState(card.blocked);
	const [blockedReason, setBlockedReason] = useState(card.blockedReason);
	const [confirmDelete, setConfirmDelete] = useState(false);

	// Comments + live sessions + assignee status
	const [comments, setComments] = useState<readonly KanbanComment[]>([]);
	const [commentDraft, setCommentDraft] = useState("");
	const [sessions, setSessions] = useState<readonly SessionOption[]>([]);
	const [assigneeStatus, setAssigneeStatus] = useState<AssigneeStatus | null>(null);

	// Delegation controls
	const [delegateMode, setDelegateMode] = useState<"existing" | "spawn">("existing");
	const [selectedSession, setSelectedSession] = useState<string>(card.assignee?.session ?? "");
	const [spawnName, setSpawnName] = useState("");
	const [spawnWorkspace, setSpawnWorkspace] = useState<string>(boardWorkspace);
	const [spawnShared, setSpawnShared] = useState(true);
	const [instructions, setInstructions] = useState("");
	const [notifyOnDelegate, setNotifyOnDelegate] = useState(true);

	// Direct message to assigned agent
	const [nudgeText, setNudgeText] = useState("");
	const [nudgeFeedback, setNudgeFeedback] = useState<string | null>(null);

	// Container places where the person can make a session (for Spawn mode)
	const places = useRolePlaces(PI_WORKSPACE, { containers: true, makes: SessionWorkspace });
	const containerPlaces = places.kind === "ready" ? places.rows : [];

	const colSelectId = useId();
	const prioSelectId = useId();
	const sessionSelectId = useId();
	const spawnPlaceId = useId();

	// Keep form state synced when card updates arrive from other editors (component is keyed by card.id)
	useEffect(() => {
		setTitle(card.title);
		setDescription(card.description);
		setColumnId(card.columnId);
		setPriority(card.priority);
		setLabelsText(card.labels.join(", "));
		setBlocked(card.blocked);
		setBlockedReason(card.blockedReason);
		if (card.assignee) setSelectedSession(card.assignee.session);
	}, [
		card.title,
		card.description,
		card.columnId,
		card.priority,
		card.labels,
		card.blocked,
		card.blockedReason,
		card.assignee,
	]);

	// Ensure default spawn container points to a valid container place when the board lives in a session
	useEffect(() => {
		if (containerPlaces.length === 0) return;
		if (!containerPlaces.some((p) => p.workspace === spawnWorkspace)) {
			setSpawnWorkspace(containerPlaces[0]!.workspace);
		}
	}, [containerPlaces, spawnWorkspace]);

	const refreshDetails = useCallback(async () => {
		const res = await loadAction.overlap(async (ctx) => {
			const [cardData, sessionData] = await Promise.all([
				read.readCard({ cardId: card.id }, ctx),
				read.listSessions({}, ctx),
			]);
			return { comments: cardData.comments, sessions: sessionData.sessions };
		});
		if (res.kind === "done") {
			setComments(res.value.comments);
			setSessions(res.value.sessions);
			setSelectedSession((prev) => prev || res.value.sessions[0]?.session || "");
		}
	}, [card.id, loadAction.overlap, read]);

	const refreshAssigneeStatus = useCallback(async () => {
		if (card.assignee === null) {
			setAssigneeStatus({ kind: "unassigned" });
			return;
		}
		const res = await statusAction.overlap((ctx) => read.assigneeStatus({ cardId: card.id, entries: 5 }, ctx));
		if (res.kind === "done") setAssigneeStatus(res.value);
	}, [card.assignee, card.id, read, statusAction.overlap]);

	useEffect(() => {
		// Re-fetch when comment count ticks up from another editor.
		void card.commentCount;
		void refreshDetails();
	}, [card.commentCount, refreshDetails]);

	useEffect(() => {
		void refreshAssigneeStatus();
	}, [refreshAssigneeStatus]);

	const handleSave = async (e: FormEvent) => {
		e.preventDefault();
		if (!write) return;
		const trimmed = title.trim();
		if (!trimmed) return;
		const labels = labelsText
			.split(",")
			.map((l) => l.trim())
			.filter(Boolean);
		await saveAction.run(async (ctx) => {
			await write.updateCard(
				{
					cardId: card.id,
					title: trimmed,
					description,
					priority,
					labels,
					blocked,
					blockedReason: blocked ? blockedReason.trim() : "",
				},
				ctx,
			);
			if (columnId !== card.columnId) {
				await write.moveCard({ cardId: card.id, columnId }, ctx);
			}
		});
	};

	const handleDelegate = async (e: FormEvent) => {
		e.preventDefault();
		if (!write) return;
		setNudgeFeedback(null);
		if (delegateMode === "existing") {
			if (!selectedSession) return;
			const res = await delegateAction.run((ctx) =>
				write.delegateCard(
					{
						cardId: card.id,
						target: { kind: "existing", session: selectedSession as SessionId },
						instructions: instructions.trim() || undefined,
						notify: notifyOnDelegate,
						requestId: uuidv7(),
					},
					ctx,
				),
			);
			if (res.kind === "done") {
				setInstructions("");
				if (res.value.notified) setNudgeFeedback(t("delegateSentFeedback"));
				void refreshDetails();
				void refreshAssigneeStatus();
			}
		} else {
			const res = await delegateAction.run((ctx) =>
				write.delegateCard(
					{
						cardId: card.id,
						target: {
							kind: "spawn",
							...(spawnWorkspace ? { workspace: spawnWorkspace as WorkspaceId } : {}),
							...(spawnName.trim() ? { name: spawnName.trim() } : {}),
							shared: spawnShared,
						},
						instructions: instructions.trim() || undefined,
						notify: notifyOnDelegate,
						requestId: uuidv7(),
					},
					ctx,
				),
			);
			if (res.kind === "done") {
				setSpawnName("");
				setInstructions("");
				if (res.value.notified) setNudgeFeedback(t("delegateSentFeedback"));
				void refreshDetails();
				void refreshAssigneeStatus();
			}
		}
	};

	const handleUnassign = async () => {
		if (!write) return;
		await delegateAction.run((ctx) => write.unassignCard({ cardId: card.id }, ctx));
		void refreshAssigneeStatus();
	};

	const handleStop = async () => {
		if (!write) return;
		await delegateAction.run((ctx) => write.stopAssignee({ cardId: card.id }, ctx));
		void refreshAssigneeStatus();
	};

	const handleNudge = async (e: FormEvent) => {
		e.preventDefault();
		if (!write || !nudgeText.trim()) return;
		setNudgeFeedback(null);
		const text = nudgeText.trim();
		const res = await notifyAction.run((ctx) =>
			write.notifyAssignee(
				{
					cardId: card.id,
					message: text,
					recordAsComment: true,
					requestId: uuidv7(),
				},
				ctx,
			),
		);
		if (res.kind === "done") {
			setNudgeText("");
			setNudgeFeedback(t("delegateSentFeedback"));
			void refreshDetails();
			void refreshAssigneeStatus();
		}
	};

	const handleAddComment = async (e: FormEvent) => {
		e.preventDefault();
		if (!write || !commentDraft.trim()) return;
		const body = commentDraft.trim();
		const res = await commentAction.run((ctx) => write.addComment({ cardId: card.id, body }, ctx));
		if (res.kind === "done") {
			setCommentDraft("");
			setComments((prev) => [...prev, res.value]);
		}
	};

	const handleToggleArchive = async () => {
		if (!write) return;
		const res = await archiveAction.run((ctx) =>
			write.updateCard({ cardId: card.id, archived: !card.archived }, ctx),
		);
		if (res.kind === "done" && !card.archived) onClose();
	};

	const statusText = (status: AssigneeStatus | null) => {
		if (!status || status.kind === "unassigned") return null;
		if (status.kind === "gone") return t("delegateStatusGone");
		switch (status.run) {
			case "busy":
				return t("delegateStatusWorking");
			case "failed":
				return t("delegateStatusFailed");
			case "stopped":
				return t("delegateStatusStopped");
			default:
				return t("delegateStatusIdle");
		}
	};

	return (
		<>
			<SheetFrame title={card.title} onClose={onClose}>
				<div className={styles.sheetBody} data-kanban-card-sheet={card.id}>
					{/* Card core fields */}
					<form className={styles.sectionBox} onSubmit={(e) => void handleSave(e)}>
						<Field.Root>
							<Field.Label>{t("cardTitle")}</Field.Label>
							<Input
								disabled={!write}
								value={title}
								onChange={(e) => setTitle(e.target.value)}
								data-kanban-detail-title=""
							/>
						</Field.Root>

						<Field.Root>
							<Field.Label>{t("cardDescription")}</Field.Label>
							<TextArea
								disabled={!write}
								rows={4}
								value={description}
								onChange={(e) => setDescription(e.target.value)}
								placeholder={t("cardDescriptionPlaceholder")}
								data-kanban-detail-description=""
							/>
						</Field.Root>

						<div className={styles.fieldGrid}>
							<Field.Root>
								<Field.Label htmlFor={colSelectId}>{t("cardColumn")}</Field.Label>
								<select
									id={colSelectId}
									className={styles.select}
									disabled={!write}
									value={columnId}
									onChange={(e) => setColumnId(e.target.value as ColumnId)}
									data-kanban-detail-column=""
								>
									{columns.map((c) => (
										<option key={c.id} value={c.id}>
											{c.name}
										</option>
									))}
								</select>
							</Field.Root>

							<Field.Root>
								<Field.Label htmlFor={prioSelectId}>{t("cardPriority")}</Field.Label>
								<select
									id={prioSelectId}
									className={styles.select}
									disabled={!write}
									value={priority}
									onChange={(e) => setPriority(e.target.value as Priority)}
									data-kanban-detail-priority=""
								>
									{PRIORITIES.map((p) => (
										<option key={p} value={p}>
											{t(priorityLabelKey(p))}
										</option>
									))}
								</select>
							</Field.Root>
						</div>

						<Field.Root>
							<Field.Label>{t("cardLabels")}</Field.Label>
							<Input
								disabled={!write}
								value={labelsText}
								onChange={(e) => setLabelsText(e.target.value)}
								placeholder={t("cardLabelsPlaceholder")}
							/>
						</Field.Root>

						<label className={styles.checkboxLabel}>
							<input
								type="checkbox"
								disabled={!write}
								checked={blocked}
								onChange={(e) => setBlocked(e.target.checked)}
							/>
							<span>{t("cardBlocked")}</span>
						</label>

						{blocked ? (
							<Field.Root>
								<Field.Label>{t("cardBlockedReason")}</Field.Label>
								<Input
									disabled={!write}
									value={blockedReason}
									onChange={(e) => setBlockedReason(e.target.value)}
									placeholder={t("cardBlockedPlaceholder")}
								/>
							</Field.Root>
						) : null}

						<ErrorLine text={saveAction.error} />

						{write ? (
							<div className={styles.rowActions}>
								<div className={styles.rowActionsEnd}>
									<Button
										type="button"
										hierarchy="tertiary"
										density="compact"
										pending={archiveAction.pending}
										onClick={() => void handleToggleArchive()}
										data-kanban-archive-card=""
									>
										{card.archived ? t("cardRestore") : t("cardArchive")}
									</Button>
									<Button
										type="button"
										hierarchy="tertiary"
										semantic="negative"
										density="compact"
										iconStart={<DeleteIcon />}
										onClick={() => setConfirmDelete(true)}
										data-kanban-delete-card=""
									>
										{t("cardDelete")}
									</Button>
								</div>
								<Button type="submit" hierarchy="primary" pending={saveAction.pending} data-kanban-save-card="">
									{t("cardSave")}
								</Button>
							</div>
						) : null}
					</form>

					{/* Delegation & agent communication section */}
					<div className={styles.sectionBox} data-kanban-delegation-section="">
						<div className={styles.rowActions}>
							<span className={styles.sectionTitle}>{t("delegateSection")}</span>
							<Button
								type="button"
								hierarchy="tertiary"
								density="compact"
								iconStart={<RefreshIcon />}
								pending={statusAction.pending}
								onClick={() => {
									void refreshDetails();
									void refreshAssigneeStatus();
								}}
							>
								{t("delegateStatusWorking") === "" ? "" : "Refresh"}
							</Button>
						</div>

						{card.assignee !== null ? (
							<div className={styles.assigneeCard} data-kanban-assigned-session={card.assignee.session}>
								<div className={styles.assigneeInfo}>
									<div className={styles.assigneeNameRow}>
										<SmartToyIcon />
										<span>
											{assigneeStatus?.kind === "live"
												? assigneeStatus.name
												: card.assignee.label || card.assignee.session}
										</span>
										{assigneeStatus?.kind === "live" ? (
											<span className={styles.runDot} data-run={assigneeStatus.run} />
										) : null}
									</div>
									<span className={styles.mutedSmall}>
										{statusText(assigneeStatus) ?? card.assignee.session}
										{card.assignee.lastNotifiedAt !== null
											? ` · ${t("delegateLastNotified")} ${formatTime(card.assignee.lastNotifiedAt)}`
											: ""}
									</span>
								</div>
								<div className={styles.rowActionsEnd}>
									<ButtonLink
										density="compact"
										hierarchy="secondary"
										iconEnd={<OpenInNewIcon />}
										href={links.href({ kind: "workspace", workspace: card.assignee.session })}
										data-kanban-open-session=""
									>
										{t("cardOpenSession")}
									</ButtonLink>
									{write && assigneeStatus?.kind === "live" && assigneeStatus.run === "busy" ? (
										<Button
											type="button"
											density="compact"
											hierarchy="secondary"
											pending={delegateAction.pending}
											onClick={() => void handleStop()}
											data-kanban-stop-assignee=""
										>
											{t("delegateStop")}
										</Button>
									) : null}
									{write ? (
										<Button
											type="button"
											density="compact"
											hierarchy="tertiary"
											pending={delegateAction.pending}
											onClick={() => void handleUnassign()}
											data-kanban-unassign=""
										>
											{t("delegateUnassign")}
										</Button>
									) : null}
								</div>
							</div>
						) : (
							<Text className={styles.muted}>{t("cardUnassigned")}</Text>
						)}

						{/* Direct follow-up message when assigned */}
						{write && card.assignee !== null ? (
							<form className={styles.quickAddForm} onSubmit={(e) => void handleNudge(e)}>
								<TextArea
									rows={2}
									value={nudgeText}
									onChange={(e) => setNudgeText(e.target.value)}
									placeholder={t("delegateNudgePlaceholder")}
									data-kanban-nudge-input=""
								/>
								<div className={styles.rowActionsEnd}>
									<Button
										type="submit"
										hierarchy="secondary"
										density="compact"
										pending={notifyAction.pending}
										disabled={!nudgeText.trim()}
										data-kanban-nudge-send=""
									>
										{t("delegateNudgeButton")}
									</Button>
								</div>
								<ErrorLine text={notifyAction.error} />
							</form>
						) : null}

						{/* Assign existing or spawn new session */}
						{write ? (
							<form className={styles.sheetBody} onSubmit={(e) => void handleDelegate(e)}>
								<div className={styles.rowActions}>
									<div className={styles.filterRow}>
										<Button
											type="button"
											density="compact"
											hierarchy={delegateMode === "existing" ? "secondary" : "tertiary"}
											onClick={() => setDelegateMode("existing")}
											data-kanban-mode-existing=""
										>
											{t("delegateAssignExisting")}
										</Button>
										<Button
											type="button"
											density="compact"
											hierarchy={delegateMode === "spawn" ? "secondary" : "tertiary"}
											onClick={() => setDelegateMode("spawn")}
											data-kanban-mode-spawn=""
										>
											{t("delegateSpawnNew")}
										</Button>
									</div>
								</div>

								{delegateMode === "existing" ? (
									<Field.Root>
										<Field.Label htmlFor={sessionSelectId}>{t("delegateExistingLabel")}</Field.Label>
										<select
											id={sessionSelectId}
											className={styles.select}
											value={selectedSession}
											onChange={(e) => setSelectedSession(e.target.value)}
											data-kanban-session-select=""
										>
											{sessions.length === 0 ? (
												<option value="">{t("delegateNoSessions")}</option>
											) : (
												sessions.map((s) => (
													<option key={s.session} value={s.session}>
														{s.name} ({s.run})
													</option>
												))
											)}
										</select>
									</Field.Root>
								) : (
									<>
										<div className={styles.fieldGrid}>
											<Field.Root>
												<Field.Label>{t("delegateSpawnName")}</Field.Label>
												<Input
													value={spawnName}
													onChange={(e) => setSpawnName(e.target.value)}
													placeholder={t("delegateSpawnNamePlaceholder")}
													data-kanban-spawn-name=""
												/>
											</Field.Root>
											{containerPlaces.length > 0 ? (
												<Field.Root>
													<Field.Label htmlFor={spawnPlaceId}>{t("delegatePlace")}</Field.Label>
													<select
														id={spawnPlaceId}
														className={styles.select}
														value={spawnWorkspace}
														onChange={(e) => setSpawnWorkspace(e.target.value)}
													>
														{containerPlaces.map((p) => (
															<option key={p.workspace} value={p.workspace}>
																{p.path.map((seg) => seg.name).join(" / ") || p.name}
															</option>
														))}
													</select>
												</Field.Root>
											) : null}
										</div>
										<label className={styles.checkboxLabel}>
											<input
												type="checkbox"
												checked={spawnShared}
												onChange={(e) => setSpawnShared(e.target.checked)}
											/>
											<span>{spawnShared ? t("delegateSharedHint") : t("delegatePrivateHint")}</span>
										</label>
									</>
								)}

								<Field.Root>
									<Field.Label>{t("delegateInstructions")}</Field.Label>
									<TextArea
										rows={2}
										value={instructions}
										onChange={(e) => setInstructions(e.target.value)}
										placeholder={t("delegateInstructionsPlaceholder")}
										data-kanban-delegate-instructions=""
									/>
								</Field.Root>

								<label className={styles.checkboxLabel}>
									<input
										type="checkbox"
										checked={notifyOnDelegate}
										onChange={(e) => setNotifyOnDelegate(e.target.checked)}
									/>
									<span>{t("delegateNotify")}</span>
								</label>

								{nudgeFeedback ? (
									<Chip.Root variant="soft" semantic="positive" density="compact">
										<Chip.Label>{nudgeFeedback}</Chip.Label>
									</Chip.Root>
								) : null}

								<ErrorLine text={delegateAction.error} />

								<div className={styles.rowActionsEnd}>
									<Button
										type="submit"
										hierarchy="primary"
										pending={delegateAction.pending}
										disabled={delegateMode === "existing" && !selectedSession}
										data-kanban-delegate-submit=""
									>
										{delegateMode === "spawn"
											? t("delegateSpawnButton")
											: notifyOnDelegate
												? t("delegateSendButton")
												: t("delegateAssignOnlyButton")}
									</Button>
								</div>
							</form>
						) : null}
					</div>

					{/* Comments / Updates section */}
					<div className={styles.sectionBox} data-kanban-comments-section="">
						<span className={styles.sectionTitle}>
							{t("commentsSection")} ({comments.length})
						</span>
						{comments.length === 0 ? (
							<Text className={styles.muted}>{t("noComments")}</Text>
						) : (
							<ul className={styles.commentList}>
								{comments.map((c) => (
									<li key={c.id} className={styles.commentItem} data-kanban-comment={c.id}>
										<div className={styles.commentMeta}>
											<strong>
												{c.authorName ||
													(c.author.kind === "server"
														? t("authorServer")
														: c.author.kind === "agent"
															? t("authorAgent")
															: t("authorUnknown"))}
											</strong>
											<span>{formatTime(c.createdAt)}</span>
										</div>
										<div className={styles.commentBody}>{c.body}</div>
									</li>
								))}
							</ul>
						)}

						{write ? (
							<form className={styles.quickAddForm} onSubmit={(e) => void handleAddComment(e)}>
								<TextArea
									rows={2}
									value={commentDraft}
									onChange={(e) => setCommentDraft(e.target.value)}
									placeholder={t("commentPlaceholder")}
									data-kanban-comment-input=""
								/>
								<div className={styles.rowActionsEnd}>
									<Button
										type="submit"
										hierarchy="secondary"
										density="compact"
										pending={commentAction.pending}
										disabled={!commentDraft.trim()}
										data-kanban-comment-submit=""
									>
										{t("commentPost")}
									</Button>
								</div>
								<ErrorLine text={commentAction.error} />
							</form>
						) : null}
					</div>
				</div>
			</SheetFrame>

			{confirmDelete && write ? (
				<ConfirmSheet
					title={t("cardDeleteConfirmTitle")}
					text={t("cardDeleteConfirmText")}
					act={t("cardDelete")}
					danger
					onConfirm={async (ctx) => {
						await write.deleteCard({ cardId: card.id }, ctx);
						onClose();
					}}
					onClose={() => setConfirmDelete(false)}
				/>
			) : null}
		</>
	);
}
