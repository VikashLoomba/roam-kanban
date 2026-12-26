// The standalone Kanban App (`vikash.kanban.app`): a global app in Pi Roam's app switcher that lists all
// Kanban boards the owner/collaborator can reach, lets them create new boards in any workspace, and opens
// any board right inside the app frame.
import { Button, Chip, EmptyState, Field, Heading, Input, Text } from "@earendil-works/elanor-react";
import {
	compareNames,
	PI_WORKSPACE,
	type SelectionRow,
	type ThingId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	AddIcon,
	type AppProps,
	ErrorLine,
	HostedView,
	NotAvailable,
	type RouteShape,
	Settings,
	SheetFrame,
	useAction,
	useLinks,
	useMakeIn,
	useMe,
	useMessages,
	useRolePlaces,
	useSelection,
	useTargetNames,
	useThings,
	useWorkspace,
	ViewColumn2Icon,
} from "@earendil-works/pi-roam/v1/web";
import { type FormEvent, useId, useMemo, useState } from "react";
import { AllBoardsSelection, BoardKind, type BoardSummary, BoardView, KanbanApp } from "./contract.ts";
import styles from "./kanban.module.css";
import { messages } from "./messages.ts";

export type KanbanAppRouteState = { readonly kind: "main" } | { readonly kind: "settings" };

export const KANBAN_APP_MAIN: KanbanAppRouteState = { kind: "main" };
export const KANBAN_APP_SETTINGS: KanbanAppRouteState = { kind: "settings" };

export const KanbanAppRoute: RouteShape<KanbanAppRouteState> = {
	parse: (segments) => {
		if (segments.length === 1 && segments[0] === "~settings") {
			return { value: KANBAN_APP_SETTINGS, inner: [] };
		}
		return { value: KANBAN_APP_MAIN, inner: segments };
	},
	format: (value) => (value.kind === "settings" ? ["~settings"] : []),
};

type BoardEntry = {
	readonly thing: ThingId;
	readonly workspace: WorkspaceId;
	readonly name: string;
	readonly summary: BoardSummary | null;
};

const PI_INFO = ["info"] as const;

/** The Kanban App (`vikash.kanban.app`). */
export function KanbanAppView({ root, path, focus, route }: AppProps<KanbanAppRouteState>) {
	const { t } = useMessages(messages);
	const me = useMe();
	const isOwner = me?.kind === "person" && me.owner;

	// Resolve Pi workspace id when opened at home (`path` empty).
	const atHome = root === null && path.length === 0;
	const piHold = useWorkspace(atHome ? PI_WORKSPACE : undefined, PI_INFO);
	const piId = piHold.kind === "ready" ? piHold.held.data.info.workspace : undefined;
	const scopeWorkspace = root ?? path[0]?.workspace ?? piId;

	if (piHold.kind === "unavailable") return <NotAvailable />;
	if (piHold.kind === "failed") return <ErrorLine text={piHold.error} />;
	if (scopeWorkspace === undefined) return <div className={styles.appOverview}>{t("loading")}</div>;

	return isOwner ? (
		<OwnerAppShell scopeWorkspace={scopeWorkspace} focus={focus} route={route} />
	) : (
		<MemberAppShell scopeWorkspace={scopeWorkspace} focus={focus} route={route} />
	);
}

/** Owner view: uses `AllBoardsSelection` across the whole Pi so every board in every project/session appears. */
function OwnerAppShell({
	scopeWorkspace,
	focus,
	route,
}: {
	readonly scopeWorkspace: WorkspaceId;
	readonly focus: AppProps<KanbanAppRouteState>["focus"];
	readonly route: AppProps<KanbanAppRouteState>["route"];
}) {
	const sel = useSelection(AllBoardsSelection, { workspace: scopeWorkspace, screen: "vikash.kanban.app" });
	const boards: readonly BoardEntry[] = useMemo(() => {
		if (sel.kind !== "ready") return [];
		return sel.rows.map((row: SelectionRow<ThingId>) => ({
			thing: row.row,
			workspace: row.parent,
			name: row.name,
			summary: (row.summary as BoardSummary | null) ?? null,
		}));
	}, [sel]);

	return (
		<AppShellLayout
			scopeWorkspace={scopeWorkspace}
			boards={boards}
			loading={sel.kind === "loading"}
			error={sel.kind === "failed" ? sel.error : undefined}
			focus={focus}
			route={route}
		/>
	);
}

/** Non-owner view: lists Kanban boards visible in the scoped workspace (things linked here or inherited). */
function MemberAppShell({
	scopeWorkspace,
	focus,
	route,
}: {
	readonly scopeWorkspace: WorkspaceId;
	readonly focus: AppProps<KanbanAppRouteState>["focus"];
	readonly route: AppProps<KanbanAppRouteState>["route"];
}) {
	const list = useThings(scopeWorkspace, { kind: BoardKind });
	const boards: readonly BoardEntry[] = useMemo(() => {
		if (list.kind !== "ready") return [];
		return [...list.rows].sort(compareNames).map((row) => ({
			thing: row.thing,
			workspace: row.from ?? scopeWorkspace,
			name: row.name,
			summary: null,
		}));
	}, [list, scopeWorkspace]);

	return (
		<AppShellLayout
			scopeWorkspace={scopeWorkspace}
			boards={boards}
			loading={list.kind === "loading"}
			error={list.kind === "failed" ? list.error : undefined}
			focus={focus}
			route={route}
		/>
	);
}

function AppShellLayout({
	scopeWorkspace,
	boards,
	loading,
	error,
	focus,
	route,
}: {
	readonly scopeWorkspace: WorkspaceId;
	readonly boards: readonly BoardEntry[];
	readonly loading: boolean;
	readonly error: string | undefined;
	readonly focus: AppProps<KanbanAppRouteState>["focus"];
	readonly route: AppProps<KanbanAppRouteState>["route"];
}) {
	const { t } = useMessages(messages);
	const links = useLinks();
	const [creating, setCreating] = useState(false);

	// Resolve workspace names for each board's home place so owners can see which project/session each board belongs to
	const placeIds = useMemo(() => [...new Set(boards.map((b) => b.workspace))], [boards]);
	const placeNames = useTargetNames(useMemo(() => ({ workspaces: placeIds }), [placeIds]));

	const focusedThing = focus?.kind === "thing" ? focus.thing : undefined;

	return (
		<div className={styles.appShell} data-kanban-app="">
			<aside className={styles.appSidebar} aria-label={t("allBoards")}>
				<div className={styles.appSidebarHeader}>
					<Heading level={2} size={5}>
						{t("allBoards")}
					</Heading>
					<Button
						type="button"
						hierarchy="primary"
						density="compact"
						iconStart={<AddIcon />}
						onClick={() => setCreating(true)}
						data-kanban-app-new-board=""
					>
						{t("newBoard")}
					</Button>
				</div>

				{error ? <ErrorLine text={error} /> : null}

				<ul className={styles.appSidebarList} data-kanban-app-board-list="">
					{loading ? (
						<li className={styles.muted}>{t("loading")}</li>
					) : (
						boards.map((b) => {
							const active = focusedThing === b.thing;
							const placeName = placeNames.workspaces.get(b.workspace)?.name ?? "";
							const href = links.href(
								{ kind: "thing", workspace: b.workspace, thing: b.thing },
								{ kind: "app", app: KanbanApp },
							);
							return (
								<li key={b.thing}>
									<a
										href={href}
										className={styles.boardNavLink}
										data-active={active ? "true" : undefined}
										data-kanban-nav-board={b.thing}
									>
										<span className={styles.boardNavTitle}>{b.name}</span>
										<span className={styles.boardNavMeta}>
											<span>{placeName}</span>
											{b.summary !== null ? <span>{t("boardCardCount", b.summary.cards)}</span> : null}
										</span>
									</a>
								</li>
							);
						})
					)}
				</ul>
			</aside>

			<main className={styles.appMain}>
				{route.value.kind === "settings" &&
				focus !== null &&
				(focus.kind === "thing" || focus.kind === "workspace") ? (
					<div className={styles.appOverview}>
						<Settings target={focus} />
					</div>
				) : focus !== null && focus.kind === "thing" ? (
					<HostedView
						target={focus}
						view={BoardView}
						piece={route.inner}
						onPiece={(piece, how) =>
							how === "push" ? route.go(KANBAN_APP_MAIN, piece) : route.replace(KANBAN_APP_MAIN, piece)
						}
					/>
				) : (
					<div className={styles.appOverview} data-kanban-app-overview="">
						{loading ? (
							<Text className={styles.muted}>{t("loading")}</Text>
						) : boards.length === 0 ? (
							<EmptyState.Root>
								<EmptyState.Illustration>
									<ViewColumn2Icon />
								</EmptyState.Illustration>
								<EmptyState.Body>
									<EmptyState.Copy>
										<EmptyState.Title level={2}>{t("noBoardsTitle")}</EmptyState.Title>
										<EmptyState.Description>{t("noBoardsDescription")}</EmptyState.Description>
									</EmptyState.Copy>
									<EmptyState.Actions>
										<Button
											type="button"
											hierarchy="primary"
											iconStart={<AddIcon />}
											onClick={() => setCreating(true)}
										>
											{t("newBoard")}
										</Button>
									</EmptyState.Actions>
								</EmptyState.Body>
							</EmptyState.Root>
						) : (
							<>
								<Heading level={1} size={3}>
									{t("appTitle")}
								</Heading>
								<Text className={styles.muted}>{t("selectBoardPrompt")}</Text>
								<div className={styles.boardGrid}>
									{boards.map((b) => {
										const placeName = placeNames.workspaces.get(b.workspace)?.name ?? "";
										const href = links.href(
											{ kind: "thing", workspace: b.workspace, thing: b.thing },
											{ kind: "app", app: KanbanApp },
										);
										return (
											<a key={b.thing} href={href} className={styles.boardTile} data-kanban-tile={b.thing}>
												<div className={styles.rowActions}>
													<strong>{b.name}</strong>
													<ViewColumn2Icon />
												</div>
												{placeName ? <span className={styles.mutedSmall}>{placeName}</span> : null}
												{b.summary !== null ? (
													<div className={styles.cardMeta}>
														<Chip.Root variant="soft" density="compact">
															<Chip.Label>{t("boardCardCount", b.summary.cards)}</Chip.Label>
														</Chip.Root>
														{b.summary.blocked > 0 ? (
															<Chip.Root variant="soft" semantic="negative" density="compact">
																<Chip.Label>
																	{b.summary.blocked} {t("filterBlocked").toLowerCase()}
																</Chip.Label>
															</Chip.Root>
														) : null}
													</div>
												) : null}
											</a>
										);
									})}
								</div>
							</>
						)}
					</div>
				)}
			</main>

			{creating ? (
				<NewBoardSheet
					defaultWorkspace={scopeWorkspace}
					onCreated={(ws, thing) => {
						setCreating(false);
						links.open({ kind: "thing", workspace: ws, thing }, { kind: "app", app: KanbanApp });
					}}
					onClose={() => setCreating(false)}
				/>
			) : null}
		</div>
	);
}

/** Modal/drawer sheet to create a new Kanban board in any workspace the user can make one in. */
function NewBoardSheet({
	defaultWorkspace,
	onCreated,
	onClose,
}: {
	readonly defaultWorkspace: WorkspaceId;
	readonly onCreated: (workspace: WorkspaceId, thing: ThingId) => void;
	readonly onClose: () => void;
}) {
	const { t } = useMessages(messages);
	const makeIn = useMakeIn();
	const action = useAction();
	const places = useRolePlaces(PI_WORKSPACE, { makes: BoardKind });
	const [name, setName] = useState("");
	const [workspace, setWorkspace] = useState<string>(defaultWorkspace);
	const placeSelectId = useId();

	const options = useMemo(() => (places.kind === "ready" ? places.rows : []), [places]);

	const handleSubmit = async (e: FormEvent) => {
		e.preventDefault();
		const trimmed = name.trim();
		if (!trimmed) return;
		const targetWs = (workspace || options[0]?.workspace || defaultWorkspace) as WorkspaceId;
		const res = await action.run((ctx) => makeIn(targetWs, BoardKind, { name: trimmed, input: {} }, ctx));
		if (res.kind === "done") onCreated(targetWs, res.value.thing);
	};

	return (
		<SheetFrame title={t("newBoard")} onClose={onClose}>
			<form className={styles.sheetBody} onSubmit={(e) => void handleSubmit(e)} data-kanban-new-board-form="">
				<Field.Root>
					<Field.Label>{t("boardNamePlaceholder")}</Field.Label>
					<Input
						autoFocus
						required
						value={name}
						onChange={(e) => setName(e.target.value)}
						placeholder={t("boardNamePlaceholder")}
						data-kanban-new-board-name=""
					/>
				</Field.Root>

				{options.length > 0 ? (
					<Field.Root>
						<Field.Label htmlFor={placeSelectId}>{t("boardPlace")}</Field.Label>
						<select
							id={placeSelectId}
							className={styles.select}
							value={workspace}
							onChange={(e) => setWorkspace(e.target.value)}
							data-kanban-new-board-place=""
						>
							{options.map((p) => (
								<option key={p.workspace} value={p.workspace}>
									{p.path.map((seg) => seg.name).join(" / ") || p.name}
								</option>
							))}
						</select>
					</Field.Root>
				) : null}

				<ErrorLine text={action.error} />

				<div className={styles.rowActionsEnd}>
					<Button type="button" hierarchy="tertiary" onClick={onClose}>
						{t("cancel")}
					</Button>
					<Button type="submit" hierarchy="primary" pending={action.pending} data-kanban-new-board-submit="">
						{t("createBoard")}
					</Button>
				</div>
			</form>
		</SheetFrame>
	);
}
