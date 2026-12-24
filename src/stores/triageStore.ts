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
import { applyFlagOverrides, isPendingRemoval, useThreadStore, type Thread } from "./threadStore";

/** How many threads the "Prioritarie" section shows. */
export const PRIORITY_LIMIT = 5;
export const PRIORITY_COLLAPSED_SETTING = "ai_priority_collapsed";
/** Results kept in memory for the lists; the oldest go first. */
const MAX_ENTRIES = 1000;

export type PriorityReadFilter = "all" | "read" | "unread";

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
  /**
   * `accountId` null lists across every mail account (unified view);
   * `readFilter` is the list's own. Threads just archived, deleted or moved
   * are left out even while the database still has them in the inbox.
   */
  loadPriority: (accountId: string | null, readFilter?: PriorityReadFilter) => Promise<void>;
  /** "Fatto": the thread goes at once, and the next one waiting takes its place. */
  dismissPriority: (item: PriorityThread) => Promise<void>;
  loadPriorityCollapsed: () => Promise<void>;
  setPriorityCollapsed: (collapsed: boolean) => void;
}

function trimmed(entries: Map<string, TriageEntry>): Map<string, TriageEntry> {
  if (entries.size <= MAX_ENTRIES) return entries;
  return new Map([...entries].slice(entries.size - MAX_ENTRIES));
}

let priorityRequest = 0;
/** What the section last asked for: the store reads the same again by itself. */
let lastAsked: { accountId: string | null; readFilter: PriorityReadFilter } | null = null;
let collapsedLoaded = false;
/** The user used the toggle: what was saved before no longer matters. */
let collapsedTouched = false;

function sameThread(a: Pick<Thread, "id" | "accountId">, b: Pick<Thread, "id" | "accountId">): boolean {
  return a.id === b.id && a.accountId === b.accountId;
}

/**
 * The reader finds a thread by id among the ones the stores know: priority
 * threads may be further down than the list has loaded, so they are handed
 * to the thread store separately. A thread that is open in the reader and
 * has just left the section (set aside, or pushed out by newer ones) stays
 * known, or the reader would go blank under the user's eyes.
 */
function shareWithReader(items: PriorityThread[]): void {
  const store = useThreadStore.getState();
  if (items.length === 0 && store.extraThreads.length === 0) return;
  const extra = items.map((item) => item.thread);
  // The thread store's selection mirrors the route (see App's sync bridge).
  const openId = store.selectedThreadId;
  const open = openId ? store.extraThreads.find((t) => t.id === openId) : undefined;
  if (open && !extra.some((t) => sameThread(t, open))) extra.push(open);
  store.setExtraThreads(extra);
}

export const useTriageStore = create<TriageState>((set, get) => ({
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

  loadPriority: async (accountId, readFilter = "all") => {
    lastAsked = { accountId, readFilter };
    const request = ++priorityRequest;
    try {
      const loaded = await getPriorityThreads(accountId, PRIORITY_LIMIT, Date.now(), {
        readFilter,
        exclude: (_account, threadId) => isPendingRemoval(threadId),
      });
      if (request !== priorityRequest) return;
      // Like the list: a thread just opened stays read even when this read
      // of the database came before the write.
      const threads = applyFlagOverrides(loaded.map((item) => item.thread));
      const priority = loaded.map((item, i) => ({ ...item, thread: threads[i] ?? item.thread }));
      set({ priority });
      shareWithReader(priority);
    } catch (err) {
      console.error("Failed to load priority threads:", err);
    }
  },

  dismissPriority: async (item) => {
    // Any list being loaded right now would bring the thread back.
    priorityRequest++;
    set((state) => ({ priority: state.priority.filter((other) => !sameThread(other.thread, item.thread)) }));
    try {
      await dismissPriorityThread(item.thread.accountId, item.thread.id, item.fingerprint);
    } catch (err) {
      console.error("Failed to set a priority thread aside:", err);
    }
    // The next thread waiting takes the free place.
    if (lastAsked) await get().loadPriority(lastAsked.accountId, lastAsked.readFilter);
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

/**
 * The section follows what the user does to its threads elsewhere, at once
 * and without waiting for the next mail sync: a thread archived, deleted,
 * reported or moved leaves it (and the next one waiting comes in), a thread
 * read or starred shows so. Nothing in the app announces these actions, but
 * all of them go through the thread store. The section calls this while it
 * is on screen; the returned function stops it.
 */
export function followThreadActions(): () => void {
  return useThreadStore.subscribe(onThreadStoreChange);
}

function onThreadStoreChange(
  state: ReturnType<typeof useThreadStore.getState>,
  previous: ReturnType<typeof useThreadStore.getState>,
): void {
  const { priority } = useTriageStore.getState();
  if (priority.length === 0) return;
  let removed = false;
  let changed = false;
  const next: PriorityThread[] = [];
  for (const item of priority) {
    if (isPendingRemoval(item.thread.id)) {
      removed = true;
      continue;
    }
    const live = state.threadMap.get(item.thread.id);
    if (
      live &&
      live !== previous.threadMap.get(item.thread.id) &&
      live.accountId === item.thread.accountId &&
      (live.isRead !== item.thread.isRead || live.isStarred !== item.thread.isStarred)
    ) {
      next.push({ ...item, thread: { ...item.thread, isRead: live.isRead, isStarred: live.isStarred } });
      changed = true;
    } else {
      next.push(item);
    }
  }
  if (!removed && !changed) return;
  useTriageStore.setState({ priority: next });
  if (removed && lastAsked) void useTriageStore.getState().loadPriority(lastAsked.accountId, lastAsked.readFilter);
}

export function resetTriageStore(): void {
  priorityRequest = 0;
  lastAsked = null;
  collapsedLoaded = false;
  collapsedTouched = false;
  useTriageStore.setState({ entries: new Map(), revision: 0, priority: [], priorityCollapsed: false });
}
