// Route shape for the Kanban board view (`BoardView`): empty (board overview) or `card/<cardId>` (card detail open).
import type { RouteShape } from "@earendil-works/pi-roam/v1/web";
import type { CardId } from "./contract.ts";

export type BoardRouteState = { readonly kind: "board" } | { readonly kind: "card"; readonly cardId: CardId };

export const BOARD_HOME: BoardRouteState = { kind: "board" };

export const BoardRoute: RouteShape<BoardRouteState> = {
	parse: (segments) => {
		if (segments.length === 0) return { value: BOARD_HOME, inner: [] };
		if (segments.length === 2 && segments[0] === "card" && segments[1]!.length > 0 && segments[1]!.length <= 64) {
			return { value: { kind: "card", cardId: segments[1]! as CardId }, inner: [] };
		}
		return undefined;
	},
	format: (value) => (value.kind === "card" ? ["card", value.cardId] : []),
};
