import { useSyncExternalStore } from "react";
import { Button } from "@/components/ui/Button";
import { CHATGPT_USAGE_URL, tauriTransport } from "@/services/ai/chatgpt/config";
import {
  dismissChatGptPlanNotice,
  getChatGptPlanNotice,
  onChatGptPlanPauseChanged,
} from "@/services/ai/chatgpt/pause";

/** Opens the page of ChatGPT's settings where usage and the limit of each app are managed. */
export function openChatGptUsage(): void {
  void tauriTransport.openUrl(CHATGPT_USAGE_URL).catch(() => {});
}

/**
 * The compact message shown when a request found the ChatGPT plan used up
 * (or not usable at all): what happened, and the way to the usage settings
 * as the first thing to do. It stays until it is closed; the same state is
 * not announced again at every later request.
 */
export function ChatGptPlanNotice() {
  const notice = useSyncExternalStore(onChatGptPlanPauseChanged, getChatGptPlanNotice);
  if (!notice) return null;

  const usedUp = notice.reason === "usage_limit";
  return (
    <div
      role="status"
      aria-label="ChatGPT"
      className="fixed bottom-28 left-1/2 -translate-x-1/2 z-50 w-80 max-w-[90vw] glass-panel rounded-lg px-3.5 py-3 shadow-md space-y-1.5"
    >
      <p className="text-[0.6875rem] font-medium uppercase tracking-wide text-text-tertiary">ChatGPT</p>
      <p className="text-sm font-medium text-text-primary">
        {usedUp ? "Limite di utilizzo raggiunto" : "Il piano ChatGPT non si può usare"}
      </p>
      <p className="text-xs text-text-secondary">
        {usedUp
          ? "Nelle impostazioni di ChatGPT puoi vedere il limite del tuo piano e quello fissato per questa app."
          : notice.message}
      </p>
      <div className="flex justify-end gap-2 pt-1">
        <Button size="xs" onClick={dismissChatGptPlanNotice}>
          Chiudi
        </Button>
        {usedUp && (
          <Button
            size="xs"
            variant="primary"
            onClick={() => {
              openChatGptUsage();
              dismissChatGptPlanNotice();
            }}
          >
            Gestisci utilizzo
          </Button>
        )}
      </div>
    </div>
  );
}
