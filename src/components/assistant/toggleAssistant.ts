import { isAiFeatureUsable } from "@/services/ai/features";
import { useUIStore } from "@/stores/uiStore";

/** Sent by the keyboard shortcut and by the command palette. */
export const ASSISTANT_TOGGLE_EVENT = "velo-toggle-assistant";

/** The assistant sits in the reading pane: with the pane hidden it has no place in the main window. */
export function hasPlaceForAssistant(): boolean {
  return useUIStore.getState().readingPanePosition !== "hidden";
}

/**
 * Opens or closes the assistant's panel, but only when it can be shown: the
 * assistant is usable (its switch is on and an AI account is ready) and the
 * reading pane is there. Otherwise the panel would be marked open without
 * ever being seen. Returns whether it toggled.
 */
export async function toggleAssistantIfUsable(): Promise<boolean> {
  if (!hasPlaceForAssistant()) return false;
  let usable = false;
  try {
    usable = await isAiFeatureUsable("assistant_panel");
  } catch {
    usable = false;
  }
  if (usable) useUIStore.getState().toggleAssistantPanel();
  return usable;
}
