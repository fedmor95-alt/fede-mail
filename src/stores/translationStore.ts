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
      const keys = Object.keys(byMessage);
      for (const old of keys.slice(0, Math.max(0, keys.length - MAX_MESSAGES))) {
        if (byMessage[old]?.status !== "translating") delete byMessage[old];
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
