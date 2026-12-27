import { router } from "@/router";
import { navigateToLabel } from "@/router/navigate";
import { isAiFeatureUsable } from "@/services/ai/features";
import { useUIStore } from "@/stores/uiStore";

/** Sent by the keyboard shortcut and by the command palette. */
export const ASSISTANT_TOGGLE_EVENT = "velo-toggle-assistant";

/** True on the pages that show mail (a folder, a label, a smart folder): the only ones with a reading pane. */
function onMailPage(): boolean {
  return /^\/(?:mail|label|smart-folder)\//.test(router.state.location.pathname);
}

/**
 * Whether the assistant can be seen where the user is now: it sits in the
 * reading pane, which exists only on the mail pages and only when it is not
 * hidden in the settings.
 */
export function hasPlaceForAssistant(): boolean {
  return useUIStore.getState().readingPanePosition !== "hidden" && onMailPage();
}

/**
 * What the shortcut and the command palette do, but only when the assistant
 * is usable (its switch is on and an AI account is ready) and the reading
 * pane is not hidden: otherwise the panel would be marked open without ever
 * being seen. On a mail page it opens or closes the panel. Anywhere else
 * (settings, calendar, tasks…) it goes to the inbox and shows the panel
 * there, never closing it unseen. Returns whether it did anything.
 */
export async function toggleAssistantIfUsable(): Promise<boolean> {
  if (useUIStore.getState().readingPanePosition === "hidden") return false;
  let usable = false;
  try {
    usable = await isAiFeatureUsable("assistant_panel");
  } catch {
    usable = false;
  }
  if (!usable) return false;
  if (onMailPage()) {
    useUIStore.getState().toggleAssistantPanel();
  } else {
    navigateToLabel("inbox");
    useUIStore.getState().showAssistantPanel();
  }
  return true;
}
