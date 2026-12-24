import { create } from "zustand";
import { getSetting, setSetting } from "@/services/db/settings";
import {
  dismissPriorityThread,
  getPriorityThreads,
  getTriageForThreads,
  onTriageResults,
  triageKey,
  type PriorityThread,
  type TriageEntry,
} from "@/services/ai/triage";
import { useThreadStore } from "./threadStore";

/** How many threads the "Prioritarie" section shows. */
export const PRIORITY_LIMIT = 5;
export const PRIORITY_COLLAPSED_SETTING = "ai_priority_collapsed";
/** Results kept in memory for the lists; the oldest go first. */
const MAX_ENTRIES = 1000;

interface TriageState {
  /** Triage results by `triageKey(accountId, threadId)`, for the threads the lists have asked about. */
  entries: Map<string, TriageEntry>;
  /** Grows whenever the background job saves results. */
  revision: number;
  /** The threads of the "Prioritarie" section, newest first. */
  priority: PriorityThread[];
  priorityCollapsed: boolean;
  /** Reads the saved triage of the given threads in one query per mail account. */
  loadForThreads: (threads: { id: string; accountId: string }[]) => Promise<void>;
  applyResults: (entries: TriageEntry[]) => void;
  /** `accountId` null lists across every mail account (unified view). */
  loadPriority: (accountId: string | null) => Promise<void>;
  dismissPriority: (item: PriorityThread) => Promise<void>;
  loadPriorityCollapsed: () => Promise<void>;
  setPriorityCollapsed: (collapsed: boolean) => void;
}

function trimmed(entries: Map<string, TriageEntry>): Map<string, TriageEntry> {
  if (entries.size <= MAX_ENTRIES) return entries;
  return new Map([...entries].slice(entries.size - MAX_ENTRIES));
}

let priorityRequest = 0;
let collapsedLoaded = false;
/** The user used the toggle: what was saved before no longer matters. */
let collapsedTouched = false;

/**
 * The reader finds a thread by id among the ones the stores know: priority
 * threads may be further down than the list has loaded, so they are handed
 * to the thread store separately.
 */
function shareWithReader(items: PriorityThread[]): void {
  const store = useThreadStore.getState();
  if (items.length === 0 && store.extraThreads.length === 0) return;
  store.setExtraThreads(items.map((item) => item.thread));
}

export const useTriageStore = create<TriageState>((set) => ({
  entries: new Map(),
  revision: 0,
  priority: [],
  priorityCollapsed: false,

  loadForThreads: async (threads) => {
    if (threads.length === 0) return;
    const byAccount = new Map<string, string[]>();
    for (const thread of threads) byAccount.set(thread.accountId, [...(byAccount.get(thread.accountId) ?? []), thread.id]);

    const found = new Map<string, TriageEntry>();
    try {
      for (const [accountId, ids] of byAccount) {
        for (const [key, entry] of await getTriageForThreads(accountId, ids)) found.set(key, entry);
      }
    } catch (err) {
      console.error("Failed to load list summaries:", err);
      return;
    }

    set((state) => {
      const entries = new Map(state.entries);
      // What was asked about and has no valid result any more goes away.
      for (const thread of threads) entries.delete(triageKey(thread.accountId, thread.id));
      for (const [key, entry] of found) entries.set(key, entry);
      return { entries: trimmed(entries) };
    });
  },

  applyResults: (results) => {
    if (results.length === 0) return;
    set((state) => {
      const entries = new Map(state.entries);
      for (const entry of results) {
        const key = triageKey(entry.accountId, entry.threadId);
        // Re-inserted so the newest results are the last to be trimmed.
        entries.delete(key);
        entries.set(key, entry);
      }
      return { entries: trimmed(entries), revision: state.revision + 1 };
    });
  },

  loadPriority: async (accountId) => {
    const request = ++priorityRequest;
    try {
      const priority = await getPriorityThreads(accountId, PRIORITY_LIMIT);
      if (request !== priorityRequest) return;
      set({ priority });
      shareWithReader(priority);
    } catch (err) {
      console.error("Failed to load priority threads:", err);
    }
  },

  dismissPriority: async (item) => {
    // Any list being loaded right now would bring the thread back.
    priorityRequest++;
    set((state) => ({
      priority: state.priority.filter(
        (other) => !(other.thread.id === item.thread.id && other.thread.accountId === item.thread.accountId),
      ),
    }));
    try {
      await dismissPriorityThread(item.thread.accountId, item.thread.id, item.fingerprint);
    } catch (err) {
      console.error("Failed to set a priority thread aside:", err);
    }
  },

  loadPriorityCollapsed: async () => {
    if (collapsedLoaded) return;
    collapsedLoaded = true;
    try {
      const saved = await getSetting(PRIORITY_COLLAPSED_SETTING);
      if (saved !== null && !collapsedTouched) set({ priorityCollapsed: saved === "true" });
    } catch {
      // the section just starts open
    }
  },

  setPriorityCollapsed: (priorityCollapsed) => {
    collapsedTouched = true;
    set({ priorityCollapsed });
    setSetting(PRIORITY_COLLAPSED_SETTING, priorityCollapsed ? "true" : "false").catch(() => {});
  },
}));

// Results saved by the background job reach the open lists without a reload.
onTriageResults((entries) => useTriageStore.getState().applyResults(entries));

export function resetTriageStore(): void {
  priorityRequest = 0;
  collapsedLoaded = false;
  collapsedTouched = false;
  useTriageStore.setState({ entries: new Map(), revision: 0, priority: [], priorityCollapsed: false });
}
