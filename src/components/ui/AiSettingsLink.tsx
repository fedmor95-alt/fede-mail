import { navigateToSettings } from "@/router/navigate";
import { isPopOutWindow } from "@/utils/popOutWindow";



/** An error as a view shows it: the sentence, and whether the settings are where it is put right. */
export interface ShownAiError {
  text: string;
  inSettings: boolean;
}



/** The way to the AI settings, next to an error that is put right there. */
export function AiSettingsLink({ onNavigate }: { onNavigate?: () => void }) {
  // A pop-out window has no settings page to go to.
  if (isPopOutWindow()) return null;
  return (
    <button
      type="button"
      onClick={() => {
        navigateToSettings("ai");
        onNavigate?.();
      }}
      className="text-xs text-accent hover:underline"
    >
      Apri le impostazioni AI
    </button>
  );
}
