// Project Manager (PM) assignment sheet: view/open PM chat, pause/resume notifications,
// remove PM, assign an existing live session, or spawn a fresh PM session.
import { Button, ButtonLink, Field, Input, Text } from "@earendil-works/elanor-react";
import { PI_WORKSPACE, type SessionId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	type Access,
	ErrorLine,
	OpenInNewIcon,
	SheetFrame,
	SmartToyIcon,
	useAction,
	useLinks,
	useMessages,
	useRolePlaces,
} from "@earendil-works/pi-roam/v1/web";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import type { BoardKind, BoardPm, SessionOption } from "./contract.ts";
import styles from "./kanban.module.css";
import { messages } from "./messages.ts";

type BoardRead = Access<typeof BoardKind.contract, "read">;
type BoardManage = Access<typeof BoardKind.contract, "manage">;

/** Modal/drawer sheet for managing a board's Project Manager (PM) session. */
export function PmSheet({
	workspace,
	pm,
	pmLiveName,
	read,
	manage,
	onClose,
}: {
	readonly workspace: WorkspaceId;
	readonly pm: BoardPm | null;
	readonly pmLiveName: string | undefined;
	readonly read: BoardRead;
	readonly manage: BoardManage | undefined;
	readonly onClose: () => void;
}) {
	const { t } = useMessages(messages);
	const links = useLinks();
	const loadAction = useAction(read);
	const pmAction = useAction(manage ?? read);

	const [sessions, setSessions] = useState<SessionOption[]>([]);
	const [mode, setMode] = useState<"existing" | "spawn">("spawn");
	const [selectedSession, setSelectedSession] = useState<string>(pm?.session ?? "");
	const [spawnName, setSpawnName] = useState("");
	const [spawnWorkspace, setSpawnWorkspace] = useState<string>(workspace);
	const [spawnShared, setSpawnShared] = useState(true);

	const places = useRolePlaces(PI_WORKSPACE, { containers: true, makes: SessionWorkspace });
	const containerPlaces = places.kind === "ready" ? places.rows : [];

	const sessionSelectId = useId();
	const spawnPlaceId = useId();

	useEffect(() => {
		if (containerPlaces.length === 0) return;
		if (!containerPlaces.some((p) => p.workspace === spawnWorkspace)) {
			setSpawnWorkspace(containerPlaces[0]!.workspace);
		}
	}, [containerPlaces, spawnWorkspace]);

	const refreshSessions = useCallback(async () => {
		const res = await loadAction.overlap((ctx) => read.listSessions({}, ctx));
		if (res.kind === "done") {
			setSessions(res.value.sessions);
			setSelectedSession((prev) => prev || res.value.sessions[0]?.session || "");
		}
	}, [loadAction.overlap, read]);

	useEffect(() => {
		void refreshSessions();
	}, [refreshSessions]);

	const handleTogglePause = async () => {
		if (!manage || !pm) return;
		await pmAction.run((ctx) => manage.setPm({ paused: !pm.paused }, ctx));
	};

	const handleClear = async () => {
		if (!manage) return;
		await pmAction.run((ctx) => manage.setPm({ target: { kind: "clear" } }, ctx));
	};

	const handleAssign = async (e: FormEvent) => {
		e.preventDefault();
		if (!manage) return;
		if (mode === "existing") {
			if (!selectedSession) return;
			const res = await pmAction.run((ctx) =>
				manage.setPm({ target: { kind: "existing", session: selectedSession as SessionId } }, ctx),
			);
			if (res.kind === "done") void refreshSessions();
		} else {
			const res = await pmAction.run((ctx) =>
				manage.setPm(
					{
						target: {
							kind: "spawn",
							...(spawnWorkspace ? { workspace: spawnWorkspace as WorkspaceId } : {}),
							...(spawnName.trim() ? { name: spawnName.trim() } : {}),
							shared: spawnShared,
						},
					},
					ctx,
				),
			);
			if (res.kind === "done") {
				setSpawnName("");
				void refreshSessions();
			}
		}
	};

	const pmSessionOption = pm ? sessions.find((s) => s.session === pm.session) : undefined;
	const pmDisplayName = pm ? pmLiveName || pmSessionOption?.name || pm.label || pm.session : "";

	return (
		<SheetFrame title={t("pmTitle")} onClose={onClose}>
			<div className={styles.sheetBody} data-kanban-pm-sheet="">
				<Text className={styles.mutedSmall}>{t("pmDescription")}</Text>

				{pm !== null ? (
					<div className={styles.assigneeCard} data-kanban-pm-current={pm.session}>
						<div className={styles.assigneeInfo}>
							<div className={styles.assigneeNameRow}>
								<SmartToyIcon />
								<span>{pmDisplayName}</span>
								{pmSessionOption ? <span className={styles.runDot} data-run={pmSessionOption.run} /> : null}
							</div>
							<span className={styles.mutedSmall}>{pm.paused ? t("pmPausedHint") : t("pmActiveHint")}</span>
						</div>
						<div className={styles.rowActionsEnd}>
							<ButtonLink
								density="compact"
								hierarchy="primary"
								iconEnd={<OpenInNewIcon />}
								href={links.href({ kind: "workspace", workspace: pm.session })}
								data-kanban-open-pm=""
							>
								{t("pmOpenChat")}
							</ButtonLink>
							{manage ? (
								<>
									<Button
										type="button"
										density="compact"
										hierarchy="secondary"
										pending={pmAction.pending}
										onClick={() => void handleTogglePause()}
										data-kanban-pm-toggle-pause=""
									>
										{pm.paused ? t("pmResume") : t("pmPause")}
									</Button>
									<Button
										type="button"
										density="compact"
										hierarchy="tertiary"
										pending={pmAction.pending}
										onClick={() => void handleClear()}
										data-kanban-pm-clear=""
									>
										{t("pmClear")}
									</Button>
								</>
							) : null}
						</div>
					</div>
				) : (
					<Text className={styles.muted}>{t("pmNone")}</Text>
				)}

				{manage ? (
					<form className={styles.sectionBox} onSubmit={(e) => void handleAssign(e)} data-kanban-pm-form="">
						<div className={styles.filterRow}>
							<Button
								type="button"
								density="compact"
								hierarchy={mode === "spawn" ? "secondary" : "tertiary"}
								onClick={() => setMode("spawn")}
								data-kanban-pm-mode-spawn=""
							>
								{t("pmSpawnNew")}
							</Button>
							<Button
								type="button"
								density="compact"
								hierarchy={mode === "existing" ? "secondary" : "tertiary"}
								onClick={() => setMode("existing")}
								data-kanban-pm-mode-existing=""
							>
								{t("pmAssignExisting")}
							</Button>
						</div>

						{mode === "existing" ? (
							<Field.Root>
								<Field.Label htmlFor={sessionSelectId}>{t("delegateExistingLabel")}</Field.Label>
								<select
									id={sessionSelectId}
									className={styles.select}
									value={selectedSession}
									onChange={(e) => setSelectedSession(e.target.value)}
									data-kanban-pm-session-select=""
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
										<Field.Label>{t("pmSpawnName")}</Field.Label>
										<Input
											value={spawnName}
											onChange={(e) => setSpawnName(e.target.value)}
											placeholder={t("pmSpawnNamePlaceholder")}
											data-kanban-pm-spawn-name=""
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
												data-kanban-pm-spawn-workspace=""
											>
												{containerPlaces.map((p) => (
													<option key={p.workspace} value={p.workspace}>
														{p.name}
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

						<ErrorLine text={pmAction.error} />

						<div className={styles.rowActionsEnd}>
							<Button
								type="submit"
								hierarchy="primary"
								density="compact"
								pending={pmAction.pending}
								disabled={mode === "existing" && !selectedSession}
								data-kanban-pm-submit=""
							>
								{mode === "spawn" ? t("pmSpawnButton") : t("pmAssignButton")}
							</Button>
						</div>
					</form>
				) : null}
			</div>
		</SheetFrame>
	);
}
