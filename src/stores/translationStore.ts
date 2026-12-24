import { create } from "zustand";
import type { MessageTranslation } from "@/services/ai/translation";

/**
 * Where each message stands with its translation. Kept outside the thread
 * view (which is rebuilt at every thread change) so that coming back to a
 * message shows its translation at once, and switching between original and
 * translation asks nothing of any model.
 */
export interface MessageTranslationState {
  status: "idle" | "translating" | "done" | "error";
  /** The language being (or last) translated into. */
  targetLang: string | null;
  /** Requests done and requests in all, while translating. */
  progress: { done: number; total: number } | null;
  result: MessageTranslation | null;
  /** The user asked to see the original again. */
  showOriginal: boolean;
  /** The offer to translate was closed for this message. */
  dismissed: boolean;
  /** The Italian sentence to show when the translation failed. */
  error: string | null;
  /** The user stopped a translation: it is not started again by itself. */
  autoOff: boolean;
}

export const IDLE_TRANSLATION: MessageTranslationState = Object.freeze({
  status: "idle",
  targetLang: null,
  progress: null,
  result: null,
  showOriginal: false,
  dismissed: false,
  error: null,
  autoOff: false,
});

/** Translated bodies are large: only the most recent messages keep theirs. */
const MAX_MESSAGES = 60;

/** How many views are showing each message right now. */
const shown = new Map<string, number>();

/**
 * Says a message is on screen: its state is kept, however many other
 * messages come after it, until the returned function is called. (Dropping
 * the state of a message on screen would make it start over.)
 */
export function keepTranslationState(key: string): () => void {
  shown.set(key, (shown.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (shown.get(key) ?? 1) - 1;
    if (count > 0) shown.set(key, count);
    else shown.delete(key);
  };
}

interface TranslationStoreState {
  byMessage: Record<string, MessageTranslationState>;
  update: (key: string, patch: Partial<MessageTranslationState>) => void;
  reset: (key: string) => void;
}

export function translationStateKey(accountId: string, messageId: string): string {
  return `${accountId}\u0000${messageId}`;
}

export const useTranslationStore = create<TranslationStoreState>((set) => ({
  byMessage: {},

  update: (key, patch) =>
    set((state) => {
      const { [key]: previous, ...others } = state.byMessage;
      // Written last, so the oldest entries are the first keys.
      const byMessage = { ...others, [key]: { ...(previous ?? IDLE_TRANSLATION), ...patch } };
      let extra = Object.keys(byMessage).length - MAX_MESSAGES;
      for (const old of Object.keys(byMessage)) {
        if (extra <= 0) break;
        // Never the one being written, one on screen, or one at work.
        if (old === key || shown.has(old) || byMessage[old]?.status === "translating") continue;
        delete byMessage[old];
        extra--;
      }
      return { byMessage };
    }),

  reset: (key) =>
    set((state) => {
      if (!(key in state.byMessage)) return state;
      const { [key]: _removed, ...byMessage } = state.byMessage;
      return { byMessage };
    }),
}));
