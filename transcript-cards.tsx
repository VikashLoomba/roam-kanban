// Transcript entry body for delegated Kanban cards and tool cards for the Kanban agent tools.

import { ButtonLink, Chip } from "@earendil-works/elanor-react";
import { agentTool, type FacetSelf } from "@earendil-works/pi-roam/v1";
import {
	OpenInNewIcon,
	SmartToyIcon,
	useLinks,
	useMessages,
	ViewColumn2Icon,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import {
	type CardCall,
	type EntryRendererProps,
	type ItemCall,
	ThingItem,
	type ToolCard,
	toolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { BoardKind, type DelegationEntryData, type PmUpdateEntryData } from "./contract.ts";
import styles from "./kanban.module.css";
import { messages } from "./messages.ts";

/** Renders a Kanban delegation or follow-up message in the assigned session's transcript. */
export function DelegationEntryBody({ entry }: EntryRendererProps<DelegationEntryData>) {
	const { t } = useMessages(messages);
	const links = useLinks();
	const { board, boardWorkspace, boardName, cardId, cardTitle, columnName, message } = entry.data;
	const href = links.href({ kind: "thing", workspace: boardWorkspace, thing: board });

	return (
		<div className={styles.delegationEntry} data-kanban-delegation={cardId}>
			<div className={styles.delegationHead}>
				<Chip.Root variant="soft" density="compact">
					<Chip.Icon>
						<ViewColumn2Icon />
					</Chip.Icon>
					<Chip.Label>{boardName}</Chip.Label>
					{columnName ? (
						<>
							<Chip.Separator />
							<Chip.Label>{columnName}</Chip.Label>
						</>
					) : null}
				</Chip.Root>
				<ButtonLink density="compact" hierarchy="tertiary" href={href} iconEnd={<OpenInNewIcon />}>
					{t("delegatedOpenBoard")}
				</ButtonLink>
			</div>
			<strong>{cardTitle}</strong>
			{message ? <div className={styles.delegationMessage}>{message}</div> : null}
		</div>
	);
}

/** Renders a coalesced PM notification card in the board PM's transcript. */
export function PmUpdateEntryBody({ entry }: EntryRendererProps<PmUpdateEntryData>) {
	const { t } = useMessages(messages);
	const links = useLinks();
	const { board, boardWorkspace, boardName, cardId, cardTitle, columnName, actorSession, actorName, events } =
		entry.data;
	const href = links.href({ kind: "thing", workspace: boardWorkspace, thing: board });

	return (
		<div className={styles.delegationEntry} data-kanban-pm-update={cardId}>
			<div className={styles.delegationHead}>
				<Chip.Root variant="soft" density="compact">
					<Chip.Icon>
						<ViewColumn2Icon />
					</Chip.Icon>
					<Chip.Label>{boardName}</Chip.Label>
					{columnName ? (
						<>
							<Chip.Separator />
							<Chip.Label>{columnName}</Chip.Label>
						</>
					) : null}
				</Chip.Root>
				<ButtonLink density="compact" hierarchy="tertiary" href={href} iconEnd={<OpenInNewIcon />}>
					{t("delegatedOpenBoard")}
				</ButtonLink>
			</div>
			<div className={styles.pmUpdateTitleRow}>
				<strong>{cardTitle}</strong>
				<span className={styles.mutedSmall}>
					<SmartToyIcon /> {actorName || actorSession}
				</span>
			</div>
			<div className={styles.pmUpdateEvents}>
				{events.map((ev, idx) => {
					const key = `${ev.kind}:${idx}`;
					if (ev.kind === "moved") {
						return (
							<div key={key} className={styles.pmEventBadge}>
								<Chip.Root variant="soft" density="compact">
									<Chip.Label>{t("pmMovedLine", ev.fromColumn, ev.toColumn)}</Chip.Label>
								</Chip.Root>
							</div>
						);
					}
					if (ev.kind === "blocked") {
						return (
							<div key={key} className={styles.pmEventBadge}>
								<Chip.Root variant="soft" semantic="warning" density="compact">
									<Chip.Icon>
										<WarningIcon />
									</Chip.Icon>
									<Chip.Label>{t("pmBlockedLine", ev.reason)}</Chip.Label>
								</Chip.Root>
							</div>
						);
					}
					if (ev.kind === "failed") {
						return (
							<div key={key} className={styles.pmEventBadge}>
								<Chip.Root variant="soft" semantic="negative" density="compact">
									<Chip.Icon>
										<WarningIcon />
									</Chip.Icon>
									<Chip.Label>{t("pmFailedLine", ev.reason)}</Chip.Label>
								</Chip.Root>
							</div>
						);
					}
					return (
						<div key={key} className={styles.delegationMessage}>
							{ev.body}
						</div>
					);
				})}
			</div>
		</div>
	);
}

const TOOL_WORDS = {
	make: ["cardMade", "cardMaking"],
	read: ["cardRead", "cardReading"],
	"read-card": ["cardRead", "cardReading"],
	"add-card": ["cardAdded", "cardAdding"],
	"update-card": ["cardUpdated", "cardUpdating"],
	"move-card": ["cardMoved", "cardMoving"],
	"delete-card": ["cardDeleted", "cardDeleting"],
	comment: ["cardCommented", "cardCommenting"],
	sessions: ["cardListedSessions", "cardListingSessions"],
	delegate: ["cardDelegated", "cardDelegating"],
	unassign: ["cardUpdated", "cardUpdating"],
	notify: ["cardNotified", "cardNotifying"],
	"stop-assignee": ["cardStoppedAssignee", "cardStoppingAssignee"],
	"assignee-status": ["cardCheckedStatus", "cardCheckingStatus"],
	"set-pm": ["cardSetPm", "cardSettingPm"],
	"add-column": ["cardManagedColumns", "cardManagingColumns"],
	"update-column": ["cardManagedColumns", "cardManagingColumns"],
	"reorder-columns": ["cardManagedColumns", "cardManagingColumns"],
	"delete-column": ["cardManagedColumns", "cardManagingColumns"],
} as const;

type ToolKey = keyof typeof TOOL_WORDS;

/** Registers human-readable transcript tool cards for all Kanban agent tools. */
export function registerKanbanToolCards(self: FacetSelf): void {
	for (const [verb, [done, running]] of Object.entries(TOOL_WORDS) as [ToolKey, readonly [string, string]][]) {
		const kind =
			verb === "delegate" || verb === "notify" ? "agent" : verb === "read" || verb === "read-card" ? "read" : "tool";
		const card: ToolCard = {
			describe: () => ({
				kind,
				verb: messages.message(done as "cardMade"),
			}),
			running: () => ({
				kind,
				verb: messages.message(running as "cardMaking"),
			}),
			description: (call: CardCall) => argTitle(call),
		};
		toolCard(
			self,
			agentTool(BoardKind.name, verb),
			verb === "make" ? { ...card, standalone: true, item: MadeBoardCard } : card,
		);
	}
}

function argTitle(call: CardCall): string | undefined {
	if (call.args.kind !== "object") return undefined;
	const value = call.args.value;
	if (typeof value.title === "string" && value.title.trim()) return value.title.trim();
	if (typeof value.name === "string" && value.name.trim()) return value.name.trim();
	if (typeof value.message === "string" && value.message.trim()) return value.message.trim().split("\n", 1)[0];
	return undefined;
}

function MadeBoardCard({ call }: { readonly call: ItemCall }) {
	const { t } = useMessages(messages);
	const board = madeOf(call);
	if (board === undefined) return null;
	return (
		<ThingItem
			session={call.session}
			thing={board as import("@earendil-works/pi-roam/v1").ThingId}
			said={t("itemMade")}
			unseen={t("cardMadeSomething")}
		/>
	);
}

function madeOf(call: { readonly subject?: CardCall["subject"]; readonly output?: string }): string | undefined {
	const kept = call.subject?.board;
	if (typeof kept === "string") return kept;
	if (call.output === undefined) return undefined;
	try {
		const parsed = JSON.parse(call.output) as { board?: unknown };
		return typeof parsed.board === "string" ? parsed.board : undefined;
	} catch {
		return undefined;
	}
}
