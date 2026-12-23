import { create } from "zustand";
import type { AiAccountKind, AiTier } from "@/services/ai/types";

export interface AiServedBy {
  accountId: string;
  label: string;
  kind: AiAccountKind;
  model: string;
}

/** What the router reports after each answered request. */
export interface AiStatusReport {
  feature: string;
  tier: AiTier;
  servedBy: AiServedBy;
  /** True when the first step of the line did not answer. */
  fellBack: boolean;
  /** Label of the first step of the line. */
  firstLabel: string | null;
}

export interface AiStatusEvent extends AiStatusReport {
  id: number;
  at: number;
}

interface AiStatusState {
  /** The last answered request, whoever served it. */
  last: AiStatusEvent | null;
  /** A fallback the user should be told about, until dismissed. */
  notice: AiStatusEvent | null;
  report: (report: AiStatusReport) => void;
  dismissNotice: () => void;
}

/** The same fallback is announced once in this span, not at every request. */
const SAME_NOTICE_QUIET_MS = 60_000;

let nextId = 1;
let lastNoticeKey = "";
let lastNoticeAt = 0;

export const useAiStatusStore = create<AiStatusState>((set) => ({
  last: null,
  notice: null,

  report: (report) => {
    const event: AiStatusEvent = { ...report, id: nextId++, at: Date.now() };
    // Automatic jobs fall back silently: nobody is waiting for them.
    if (!report.fellBack || report.tier !== "interactive") {
      set({ last: event });
      return;
    }
    const key = `${report.firstLabel}\u0000${report.servedBy.accountId}\u0000${report.servedBy.model}`;
    if (key === lastNoticeKey && event.at - lastNoticeAt < SAME_NOTICE_QUIET_MS) {
      set({ last: event });
      return;
    }
    lastNoticeKey = key;
    lastNoticeAt = event.at;
    set({ last: event, notice: event });
  },

  dismissNotice: () => set({ notice: null }),
}));

/** The sentence shown when another step of the line answered. */
export function fallbackNoticeText(event: AiStatusReport): string {
  const who = `${event.servedBy.label} · ${event.servedBy.model}`;
  return event.firstLabel
    ? `Ha risposto ${who} perché ${event.firstLabel} non era disponibile`
    : `Ha risposto ${who}`;
}

export function resetAiStatusStore(): void {
  lastNoticeKey = "";
  lastNoticeAt = 0;
  useAiStatusStore.setState({ last: null, notice: null });
}
