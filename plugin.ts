// The maker of the Kanban plugin's names (`vikash.kanban.<short>`). Imports nothing of the plugin's so every module
// can import it without cycles.
import { plugin } from "@earendil-works/pi-roam/v1";

/** The maker of the plugin's names. */
export const kanbanPlugin = plugin("vikash.kanban");
