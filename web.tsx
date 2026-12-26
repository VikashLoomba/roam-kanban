// The Kanban plugin on the page: registers `BoardKind` with `BoardView`, the standalone `KanbanApp`,
// composer `@` mentions for boards, transcript delegation entry rendering, agent tool cards, and translations.
import { defineFacet, Pi, Translations } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { appView, Recommended, thingPage, ViewColumn2Icon } from "@earendil-works/pi-roam/v1/web";
import { thingMention } from "@earendil-works/pi-roam/v1/web/mentions";
import { entryRenderer } from "@earendil-works/pi-roam/v1/web/transcript";
import { BoardRoute } from "./board-route.ts";
import { BOARD_READ, BoardScreen } from "./board-view.tsx";
import { BoardKind, BoardView, DelegationEntry, KanbanApp, PmUpdateEntry } from "./contract.ts";
import { KANBAN_APP_SETTINGS, KanbanAppRoute, KanbanAppView } from "./kanban-app.tsx";
import { messages } from "./messages.ts";
import { DelegationEntryBody, PmUpdateEntryBody, registerKanbanToolCards } from "./transcript-cards.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, BoardKind, {
		title: messages.message("kindTitle"),
		icon: ViewColumn2Icon,
		views: [
			{
				id: BoardView,
				title: messages.message("viewTitle"),
				area: "main",
				component: BoardScreen,
				route: BoardRoute,
				read: BOARD_READ,
				keepMounted: true,
			},
		],
	});

	appView(self, {
		id: KanbanApp,
		title: messages.message("appTitle"),
		icon: ViewColumn2Icon,
		component: KanbanAppView,
		route: KanbanAppRoute,
		settingsPiece: KANBAN_APP_SETTINGS,
	});

	thingMention(self, BoardKind, {
		title: messages.message("kindTitle"),
		icon: ViewColumn2Icon,
	});

	entryRenderer(self, DelegationEntry, DelegationEntryBody);
	entryRenderer(self, PmUpdateEntry, PmUpdateEntryBody);
	registerKanbanToolCards(self);

	self.contribute(Recommended, [
		{ place: Pi, kinds: [BoardKind] },
		{ place: Project, kinds: [BoardKind] },
		{ place: SessionWorkspace, kinds: [BoardKind] },
	]);

	self.contribute(Translations, messages.translations);
});
