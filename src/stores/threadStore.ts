import { create } from "zustand";

export interface Thread {
  id: string;
  accountId: string;
  subject: string | null;
  snippet: string | null;
  lastMessageAt: number;
  messageCount: number;
  isRead: boolean;
  isStarred: boolean;
  isPinned: boolean;
  isMuted: boolean;
  hasAttachments: boolean;
  labelIds: string[];
  fromName: string | null;
  fromAddress: string | null;
  /** PEC thread status, see services/pec/pecStatus.ts. */
  pecStatus?: string | null;
}

interface ThreadState {
  threads: Thread[];
  threadMap: Map<string, Thread>;
  selectedThreadId: string | null;
  selectedThreadIds: Set<string>;
  isLoading: boolean;
  searchQuery: string;
  searchThreadIds: Set<string> | null; // null = no active search
  /** Unified search results (local + server, all accounts); null = not searching */
  searchResults: Thread[] | null;
  searchPending: boolean;
  /**
   * Threads shown outside the list (the "Prioritarie" section): they can be
   * opened and acted on by id, but are not part of the list or of its order.
   */
  extraThreads: Thread[];
  setExtraThreads: (threads: Thread[]) => void;
  /**
   * Threads of the inbox groups ("Social", "Promozioni"…) that were opened:
   * like `extraThreads`, they may be older than what the list has loaded.
   */
  bundleThreads: Thread[];
  setBundleThreads: (threads: Thread[]) => void;
  setSearchResults: (results: Thread[] | null, pending: boolean) => void;
  setThreads: (threads: Thread[]) => void;
  selectThread: (id: string | null) => void;
  toggleThreadSelection: (id: string) => void;
  selectThreadRange: (id: string) => void;
  clearMultiSelect: () => void;
  selectAll: () => void;
  selectAllFromHere: () => void;
  setLoading: (loading: boolean) => void;
  updateThread: (id: string, updates: Partial<Thread>) => void;
  removeThread: (id: string) => void;
  removeThreads: (ids: string[]) => void;
  setSearch: (query: string, threadIds: Set<string> | null) => void;
  clearSearch: () => void;
}

/**
 * Read/star changes made in the UI win over list reloads for a short while:
 * a reload can read the DB before the queued local write lands (e.g. during
 * a sync), which would flip a just-opened message back to unread.
 */
const FLAG_OVERRIDE_MS = 30_000;
const flagOverrides = new Map<
  string,
  { updates: Partial<Thread>; until: number }
>();

export function applyFlagOverrides(threads: Thread[]): Thread[] {
  if (flagOverrides.size === 0) return threads;
  const now = Date.now();
  for (const [id, o] of flagOverrides)
    if (o.until < now) flagOverrides.delete(id);
  return threads.map((t) => {
    const o = flagOverrides.get(t.id);
    return o ? { ...t, ...o.updates } : t;
  });
}

/**
 * Threads removed from the view whose delete/archive hasn't reached the DB
 * yet (Ctrl+Z window): list reloads must not bring them back.
 */
const PENDING_REMOVAL_MS = 10_000; // a bit longer than the 6 s undo window
const pendingRemovals = new Map<string, number>();

/** Called when a deferred delete/archive is undone: let reloads show them again. */
export function clearPendingRemovals(ids?: Iterable<string>): void {
  if (!ids) {
    pendingRemovals.clear();
    return;
  }
  for (const id of ids) pendingRemovals.delete(id);
}

/** True while a thread taken out of the view may still be in the database as before. */
export function isPendingRemoval(id: string): boolean {
  const until = pendingRemovals.get(id);
  return until !== undefined && until >= Date.now();
}

function markPendingRemoval(id: string): void {
  pendingRemovals.set(id, Date.now() + PENDING_REMOVAL_MS);
}

function withoutPending(threads: Thread[]): Thread[] {
  if (pendingRemovals.size === 0) return threads;
  const now = Date.now();
  for (const [id, until] of pendingRemovals) if (until < now) pendingRemovals.delete(id);
  return threads.filter((t) => !pendingRemovals.has(t.id));
}

/** Takes in threads shown outside the list, so that they are found by id. */
function withOutsideThreads(state: ThreadState, loaded: Thread[]): { shown: Thread[]; threadMap: Map<string, Thread> } {
  // Like the list: what the user just did wins over what was read meanwhile.
  const shown = applyFlagOverrides(loaded).filter((t) => !isPendingRemoval(t.id));
  // The list's own copy of a thread is the fresher one: it stays.
  const listed = new Set([...state.threads, ...(state.searchResults ?? [])].map((t) => t.id));
  const threadMap = new Map(state.threadMap);
  for (const thread of shown) {
    if (!listed.has(thread.id)) threadMap.set(thread.id, thread);
  }
  return { shown, threadMap };
}

export const useThreadStore = create<ThreadState>((set, get) => ({
  threads: [],
  threadMap: new Map(),
  selectedThreadId: null,
  selectedThreadIds: new Set(),
  isLoading: false,
  searchQuery: "",
  searchThreadIds: null,
  searchResults: null,
  searchPending: false,
  extraThreads: [],
  setExtraThreads: (loaded) =>
    set((state) => {
      const { shown, threadMap } = withOutsideThreads(state, loaded);
      return { extraThreads: shown, threadMap };
    }),
  bundleThreads: [],
  setBundleThreads: (loaded) =>
    set((state) => {
      const { shown, threadMap } = withOutsideThreads(state, loaded);
      return { bundleThreads: shown, threadMap };
    }),
  setSearchResults: (searchResults, searchPending) =>
    set((state) => ({
      searchResults,
      searchPending,
      // Make results resolvable by id (reading pane, actions)
      threadMap: searchResults
        ? new Map([
            ...state.threadMap,
            ...searchResults.map((t) => [t.id, t] as const),
          ])
        : state.threadMap,
    })),

  setThreads: (loaded) =>
    set((state) => {
      const threads = withoutPending(applyFlagOverrides(loaded));
      return {
        threads,
        threadMap: new Map(
          [...state.extraThreads, ...state.bundleThreads, ...(state.searchResults ?? []), ...threads].map((t) => [t.id, t]),
        ),
      };
    }),
  selectThread: (selectedThreadId) =>
    set({ selectedThreadId, selectedThreadIds: new Set() }),
  toggleThreadSelection: (id) =>
    set((state) => {
      const next = new Set(state.selectedThreadIds);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return { selectedThreadIds: next };
    }),
  selectThreadRange: (id) => {
    const state = get();
    const threads = state.threads;
    // Find the anchor: the currently viewed thread, or the last selected one.
    // The viewed thread may not be in the list (opened from "Prioritarie").
    const viewed = threads.some((t) => t.id === state.selectedThreadId) ? state.selectedThreadId : null;
    const anchor = viewed ?? [...state.selectedThreadIds].pop();
    if (!anchor) {
      set({ selectedThreadIds: new Set([id]) });
      return;
    }
    const anchorIdx = threads.findIndex((t) => t.id === anchor);
    const targetIdx = threads.findIndex((t) => t.id === id);
    if (anchorIdx === -1 || targetIdx === -1) return;
    const start = Math.min(anchorIdx, targetIdx);
    const end = Math.max(anchorIdx, targetIdx);
    const rangeIds = threads.slice(start, end + 1).map((t) => t.id);
    set((s) => ({
      selectedThreadIds: new Set([...s.selectedThreadIds, ...rangeIds]),
    }));
  },
  clearMultiSelect: () => set({ selectedThreadIds: new Set() }),
  selectAll: () => {
    const threads = get().threads;
    set({ selectedThreadIds: new Set(threads.map((t) => t.id)) });
  },
  selectAllFromHere: () => {
    const { threads, selectedThreadId } = get();
    const idx = threads.findIndex((t) => t.id === selectedThreadId);
    const startIdx = idx === -1 ? 0 : idx;
    const ids = threads.slice(startIdx).map((t) => t.id);
    set((s) => ({
      selectedThreadIds: new Set([...s.selectedThreadIds, ...ids]),
    }));
  },
  setLoading: (isLoading) => set({ isLoading }),
  updateThread: (id, updates) =>
    set((state) => {
      const flags: Partial<Thread> = {};
      if (updates.isRead !== undefined) flags.isRead = updates.isRead;
      if (updates.isStarred !== undefined) flags.isStarred = updates.isStarred;
      if (Object.keys(flags).length > 0) {
        const prev = flagOverrides.get(id)?.updates;
        flagOverrides.set(id, {
          updates: { ...prev, ...flags },
          until: Date.now() + FLAG_OVERRIDE_MS,
        });
      }
      const threads = state.threads.map((t) =>
        t.id === id ? { ...t, ...updates } : t,
      );
      const threadMap = new Map(state.threadMap);
      const existing = threadMap.get(id);
      if (existing) threadMap.set(id, { ...existing, ...updates });
      const searchResults = state.searchResults?.map((t) =>
        t.id === id ? { ...t, ...updates } : t,
      ) ?? null;
      const extraThreads = state.extraThreads.some((t) => t.id === id)
        ? state.extraThreads.map((t) => (t.id === id ? { ...t, ...updates } : t))
        : state.extraThreads;
      const bundleThreads = state.bundleThreads.some((t) => t.id === id)
        ? state.bundleThreads.map((t) => (t.id === id ? { ...t, ...updates } : t))
        : state.bundleThreads;
      return { threads, threadMap, searchResults, extraThreads, bundleThreads };
    }),
  removeThread: (id) =>
    set((state) => {
      markPendingRemoval(id);
      const threadMap = new Map(state.threadMap);
      threadMap.delete(id);
      const next = new Set(state.selectedThreadIds);
      next.delete(id);
      return {
        threads: state.threads.filter((t) => t.id !== id),
        searchResults: state.searchResults?.filter((t) => t.id !== id) ?? null,
        extraThreads: state.extraThreads.filter((t) => t.id !== id),
        bundleThreads: state.bundleThreads.filter((t) => t.id !== id),
        threadMap,
        selectedThreadId:
          state.selectedThreadId === id ? null : state.selectedThreadId,
        selectedThreadIds: next,
      };
    }),
  removeThreads: (ids) =>
    set((state) => {
      const idsSet = new Set(ids);
      for (const id of ids) markPendingRemoval(id);
      const threadMap = new Map(state.threadMap);
      for (const id of ids) threadMap.delete(id);
      const next = new Set(state.selectedThreadIds);
      for (const id of ids) next.delete(id);
      return {
        threads: state.threads.filter((t) => !idsSet.has(t.id)),
        searchResults: state.searchResults?.filter((t) => !idsSet.has(t.id)) ?? null,
        extraThreads: state.extraThreads.filter((t) => !idsSet.has(t.id)),
        bundleThreads: state.bundleThreads.filter((t) => !idsSet.has(t.id)),
        threadMap,
        selectedThreadId:
          state.selectedThreadId && idsSet.has(state.selectedThreadId)
            ? null
            : state.selectedThreadId,
        selectedThreadIds: next,
      };
    }),
  setSearch: (query, threadIds) =>
    set({ searchQuery: query, searchThreadIds: threadIds }),
  clearSearch: () =>
    set({
      searchQuery: "",
      searchThreadIds: null,
      searchResults: null,
      searchPending: false,
    }),
}));
