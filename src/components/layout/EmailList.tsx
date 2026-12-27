import { useEffect, useCallback, useMemo, useRef, useState } from "react";
import { CSSTransition } from "react-transition-group";
import { ThreadCard } from "../email/ThreadCard";
import { CategoryTabs } from "../email/CategoryTabs";
import { PrioritySection } from "../email/PrioritySection";
import { EmailListSkeleton } from "../ui/Skeleton";
import { useThreadStore, type Thread } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import { useUIStore } from "@/stores/uiStore";
import { useActiveLabel, useSelectedThreadId, useActiveCategory } from "@/hooks/useRouteNavigation";
import { useListSummaries } from "@/hooks/useListSummaries";
import { navigateToThread, navigateToLabel } from "@/router/navigate";
import { getThreadsForAccount, getThreadsForCategory, getThreadLabelIds, deleteThread as deleteThreadFromDb } from "@/services/db/threads";
import { getCategoriesForThreads, getCategoryUnreadCounts } from "@/services/db/threadCategories";
import { getActiveFollowUpThreadIds } from "@/services/db/followUpReminders";
import { getBundleRules, getHeldThreadIds, getBundleSummaries, type DbBundleRule } from "@/services/db/bundleRules";
import { getGmailClient } from "@/services/gmail/tokenManager";
import { archiveThread, trashThread, permanentDeleteThread, spamThread } from "@/services/emailActions";
import { useLabelStore } from "@/stores/labelStore";
import { useSmartFolderStore } from "@/stores/smartFolderStore";
import { useContextMenuStore } from "@/stores/contextMenuStore";
import { useComposerStore } from "@/stores/composerStore";
import { getMessagesForThread } from "@/services/db/messages";
import { getSmartFolderSearchQuery, mapSmartFolderRows, type SmartFolderRow } from "@/services/search/smartFolderQuery";
import { getDb } from "@/services/db/connection";
import { Archive, Trash2, X, Ban, Filter, ChevronRight, Package, FolderSearch } from "lucide-react";
import { EmptyState } from "../ui/EmptyState";
import {
  InboxClearIllustration,
  NoSearchResultsIllustration,
  NoAccountIllustration,
  GenericEmptyIllustration,
} from "../ui/illustrations";

const PAGE_SIZE = 50;

// Map sidebar labels to Gmail label IDs
const LABEL_NAMES: Record<string, string> = {
  inbox: "Posta in arrivo",
  starred: "Speciali",
  snoozed: "Posticipati",
  sent: "Inviata",
  drafts: "Bozze",
  trash: "Cestino",
  spam: "Posta indesiderata",
  all: "Tutta la posta",
  archive: "Archivio",
};

const CATEGORY_LABELS: Record<string, string> = {
  Primary: "Principale",
  Updates: "Aggiornamenti",
  Promotions: "Promozioni",
  Social: "Social",
  Newsletters: "Newsletter",
};

const LABEL_MAP: Record<string, string> = {
  inbox: "INBOX",
  starred: "STARRED",
  sent: "SENT",
  drafts: "DRAFT",
  trash: "TRASH",
  spam: "SPAM",
  snoozed: "SNOOZED",
  all: "", // no filter
};

/** What was read of an inbox group that was opened. */
interface LoadedBundle {
  ids: Set<string>;
  followUps: Set<string>;
  hasMore: boolean;
  failed: boolean;
}

export function EmailList({ width, listRef }: { width?: number; listRef?: React.Ref<HTMLDivElement> }) {
  const threads = useThreadStore((s) => s.threads);
  const selectedThreadId = useSelectedThreadId();
  const selectedThreadIds = useThreadStore((s) => s.selectedThreadIds);
  const isLoading = useThreadStore((s) => s.isLoading);
  const setThreads = useThreadStore((s) => s.setThreads);
  const setLoading = useThreadStore((s) => s.setLoading);
  const removeThreads = useThreadStore((s) => s.removeThreads);
  const clearMultiSelect = useThreadStore((s) => s.clearMultiSelect);
  const selectAll = useThreadStore((s) => s.selectAll);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const unifiedView = useAccountStore((s) => s.unifiedView);
  // null = every account (unified view). Kept separate from activeAccountId,
  // which follows the opened thread and must not reload the list.
  const listAccountId = unifiedView ? null : activeAccountId;
  const hasAccount = activeAccountId !== null;
  const activeLabel = useActiveLabel();
  const readFilter = useUIStore((s) => s.readFilter);
  const setReadFilter = useUIStore((s) => s.setReadFilter);
  const readingPanePosition = useUIStore((s) => s.readingPanePosition);
  const userLabels = useLabelStore((s) => s.labels);
  const smartFolders = useSmartFolderStore((s) => s.folders);

  // Detect smart folder mode
  const isSmartFolder = activeLabel.startsWith("smart-folder:");
  const smartFolderId = isSmartFolder ? activeLabel.replace("smart-folder:", "") : null;
  const activeSmartFolder = smartFolderId ? smartFolders.find((f) => f.id === smartFolderId) ?? null : null;

  const inboxViewMode = useUIStore((s) => s.inboxViewMode);
  const routerCategory = useActiveCategory();

  // In split mode, use the router's category; in unified mode, always use "All"
  const activeCategory = inboxViewMode === "split" ? routerCategory : "All";
  const setActiveCategory = inboxViewMode === "split"
    ? (cat: string) => navigateToLabel("inbox", { category: cat })
    : () => {};

  const [hasMore, setHasMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [categoryMap, setCategoryMap] = useState<Map<string, string>>(() => new Map());
  const [categoryUnreadCounts, setCategoryUnreadCounts] = useState<Map<string, number>>(() => new Map());
  const [followUpThreadIds, setFollowUpThreadIds] = useState<Set<string>>(() => new Set());
  const [bundleRules, setBundleRules] = useState<DbBundleRule[]>([]);
  const [heldThreadIds, setHeldThreadIds] = useState<Set<string>>(() => new Set());
  const [expandedBundles, setExpandedBundles] = useState<Set<string>>(() => new Set());
  // Groups opened so far, with how many pages of each to read: they stay read when closed
  const [bundlePages, setBundlePages] = useState<Map<string, number>>(() => new Map());
  const [loadedBundles, setLoadedBundles] = useState<Map<string, LoadedBundle>>(() => new Map());
  // Goes up every time the list is read again from the database
  const [listVersion, setListVersion] = useState(0);
  const [bundleSummaries, setBundleSummaries] = useState<Map<string, { count: number; latestSubject: string | null; latestSender: string | null }>>(() => new Map());

  const openMenu = useContextMenuStore((s) => s.openMenu);
  const multiSelectCount = selectedThreadIds.size;

  const openComposer = useComposerStore((s) => s.openComposer);
  const multiSelectBarRef = useRef<HTMLDivElement>(null);

  const handleThreadContextMenu = useCallback((e: React.MouseEvent, threadId: string) => {
    e.preventDefault();
    openMenu("thread", { x: e.clientX, y: e.clientY }, { threadId });
  }, [openMenu]);

  const handleDraftClick = useCallback(async (thread: Thread) => {
    // Drafts belong to the thread's account (the unified view mixes them).
    const accountId = thread.accountId || activeAccountId;
    if (!accountId) return;
    try {
      const messages = await getMessagesForThread(accountId, thread.id);
      // Get the last message (the draft)
      const draftMsg = messages[messages.length - 1];
      if (!draftMsg) return;

      // Look up the Gmail draft ID so auto-save can update the existing draft
      let draftId: string | null = null;
      try {
        const client = await getGmailClient(accountId);
        const drafts = await client.listDrafts();
        const match = drafts.find((d) => d.message.id === draftMsg.id);
        if (match) draftId = match.id;
      } catch {
        // If we can't get draft ID, composer will create a new draft on save
      }

      const to = draftMsg.to_addresses
        ? draftMsg.to_addresses.split(",").map((a) => a.trim()).filter(Boolean)
        : [];
      const cc = draftMsg.cc_addresses
        ? draftMsg.cc_addresses.split(",").map((a) => a.trim()).filter(Boolean)
        : [];
      const bcc = draftMsg.bcc_addresses
        ? draftMsg.bcc_addresses.split(",").map((a) => a.trim()).filter(Boolean)
        : [];

      // The composer sends from the active account
      useAccountStore.setState({ activeAccountId: accountId });
      openComposer({
        mode: "new",
        to,
        cc,
        bcc,
        subject: draftMsg.subject ?? "",
        bodyHtml: draftMsg.body_html ?? draftMsg.body_text ?? "",
        threadId: thread.id,
        threadAccountId: accountId,
        draftId,
      });
    } catch (err) {
      console.error("Failed to open draft:", err);
    }
  }, [activeAccountId, openComposer]);

  const handleThreadClick = useCallback((thread: Thread) => {
    if (activeLabel === "drafts") {
      handleDraftClick(thread);
    } else {
      navigateToThread(thread.id);
    }
  }, [activeLabel, handleDraftClick]);

  // Bulk actions go through emailActions: each thread runs against its own
  // account (selections can span accounts), with undo and offline queueing.
  const handleBulkDelete = async () => {
    if (!activeAccountId || multiSelectCount === 0) return;
    const ids = [...selectedThreadIds];
    if (activeLabel === "trash") {
      removeThreads(ids);
      for (const id of ids) {
        const accountId = useThreadStore.getState().threadMap.get(id)?.accountId ?? activeAccountId;
        try {
          await permanentDeleteThread(accountId, id, []);
          await deleteThreadFromDb(accountId, id);
        } catch (err) {
          console.error("Bulk delete failed:", err);
        }
      }
      return;
    }
    await Promise.all(ids.map((id) => trashThread(activeAccountId, id, [])));
  };

  const handleBulkArchive = async () => {
    if (!activeAccountId || multiSelectCount === 0) return;
    const ids = [...selectedThreadIds];
    await Promise.all(ids.map((id) => archiveThread(activeAccountId, id, [])));
  };

  const handleBulkSpam = async () => {
    if (!activeAccountId || multiSelectCount === 0) return;
    const ids = [...selectedThreadIds];
    const isSpamView = activeLabel === "spam";
    await Promise.all(ids.map((id) => spamThread(activeAccountId, id, [], !isSpamView)));
  };

  const searchThreadIds = useThreadStore((s) => s.searchThreadIds);
  const searchResults = useThreadStore((s) => s.searchResults);
  const searchQuery = useThreadStore((s) => s.searchQuery);

  const filteredThreads = useMemo(() => {
    // Unified search replaces the folder list with its own results
    let filtered = searchResults ?? threads;
    if (searchResults === null && searchThreadIds !== null) {
      filtered = filtered.filter((t) => searchThreadIds.has(t.id));
    }
    // Apply read filter
    if (readFilter === "unread") filtered = filtered.filter((t) => !t.isRead);
    else if (readFilter === "read") filtered = filtered.filter((t) => t.isRead);
    // Category filtering is now server-side (Phase 4) — no client-side filter needed
    return filtered;
  }, [threads, readFilter, searchThreadIds, searchResults]);

  // Groups are for the whole inbox: a search shows everything it finds.
  const showBundles = activeLabel === "inbox" && activeCategory === "All"
    && searchResults === null && searchThreadIds === null;

  // AI one-line summaries of the listed threads, read for the whole page at once
  const bundleThreads = useThreadStore((s) => s.bundleThreads);
  const summarizedThreads = useMemo(() => {
    if (!showBundles || bundleThreads.length === 0) return filteredThreads;
    const listed = new Set(filteredThreads.map((t) => t.id));
    return [...filteredThreads, ...bundleThreads.filter((t) => !listed.has(t.id))];
  }, [filteredThreads, bundleThreads, showBundles]);
  const listSummaries = useListSummaries(summarizedThreads);

  // Pre-compute bundled category Set for O(1) lookups in filter
  const bundledCategorySet = useMemo(
    () => new Set(bundleRules.map((r) => r.category)),
    [bundleRules],
  );

  // Memoize visible threads (excludes bundled/held threads in "All" inbox view)
  const visibleThreads = useMemo(() => {
    if (!showBundles) return filteredThreads;
    return filteredThreads.filter((t) => {
      const cat = categoryMap.get(t.id);
      if (cat && bundledCategorySet.has(cat)) return false;
      if (heldThreadIds.has(t.id)) return false;
      return true;
    });
  }, [filteredThreads, showBundles, categoryMap, bundledCategorySet, heldThreadIds]);

  const mapDbThreads = useCallback(async (dbThreads: Awaited<ReturnType<typeof getThreadsForAccount>>): Promise<Thread[]> => {
    return Promise.all(
      dbThreads.map(async (t) => {
        const labelIds = await getThreadLabelIds(t.account_id, t.id);
        return {
          id: t.id,
          accountId: t.account_id,
          subject: t.subject,
          snippet: t.snippet,
          lastMessageAt: t.last_message_at ?? 0,
          messageCount: t.message_count,
          isRead: t.is_read === 1,
          isStarred: t.is_starred === 1,
          isPinned: t.is_pinned === 1,
          isMuted: t.is_muted === 1,
          hasAttachments: t.has_attachments === 1,
          labelIds,
          fromName: t.from_name,
          fromAddress: t.from_address,
          pecStatus: t.pec_status ?? null,
        };
      }),
    );
  }, []);

  const clearSearch = useThreadStore((s) => s.clearSearch);

  // Folder switches can overlap with slow loads; only the newest request
  // may write to the list.
  const loadRequestRef = useRef(0);
  const loadThreads = useCallback(async () => {
    if (!hasAccount) {
      setThreads([]);
      return;
    }

    const request = ++loadRequestRef.current;
    const isCurrent = () => request === loadRequestRef.current;
    setLoading(true);
    setHasMore(true);
    try {
      // Smart folder query path
      if (isSmartFolder && activeSmartFolder) {
        const { sql, params } = getSmartFolderSearchQuery(
          activeSmartFolder.query,
          activeAccountId,
          PAGE_SIZE,
        );
        const db = await getDb();
        const rows = await db.select<SmartFolderRow[]>(sql, params);
        const mapped = await mapSmartFolderRows(rows);
        if (!isCurrent()) return;
        setThreads(mapped);
        setHasMore(false); // Smart folders load all at once
      } else {
        let dbThreads;
        // Server-side category filtering for inbox
        if (activeLabel === "inbox" && activeCategory !== "All") {
          dbThreads = await getThreadsForCategory(listAccountId, activeCategory, PAGE_SIZE, 0);
        } else {
          const gmailLabelId = LABEL_MAP[activeLabel] ?? activeLabel;
          dbThreads = await getThreadsForAccount(
            listAccountId,
            gmailLabelId || undefined,
            PAGE_SIZE,
            0,
          );
        }

        const mapped = await mapDbThreads(dbThreads);
        if (!isCurrent()) return;
        setThreads(mapped);
        setHasMore(dbThreads.length === PAGE_SIZE);
      }
      setListVersion((v) => v + 1);
    } catch (err) {
      console.error("Failed to load threads:", err);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [hasAccount, listAccountId, isSmartFolder ? activeAccountId : null, activeLabel, activeCategory, isSmartFolder, activeSmartFolder, setThreads, setLoading, mapDbThreads]);

  // A search ends when the user changes folder, not when a sync reloads the list
  useEffect(() => {
    clearSearch();
  }, [listAccountId, activeLabel, activeCategory, activeSmartFolder?.id, clearSearch]);

  const loadMore = useCallback(async () => {
    if (!hasAccount || loadingMore || !hasMore) return;

    setLoadingMore(true);
    try {
      const offset = threads.length;
      let dbThreads;
      if (activeLabel === "inbox" && activeCategory !== "All") {
        dbThreads = await getThreadsForCategory(listAccountId, activeCategory, PAGE_SIZE, offset);
      } else {
        const gmailLabelId = LABEL_MAP[activeLabel] ?? activeLabel;
        dbThreads = await getThreadsForAccount(
          listAccountId,
          gmailLabelId || undefined,
          PAGE_SIZE,
          offset,
        );
      }

      const mapped = await mapDbThreads(dbThreads);
      if (mapped.length > 0) {
        // Read the list now (a sync may have reloaded it meanwhile) and skip
        // threads already shown: offsets shift when threads are added/removed.
        const current = useThreadStore.getState().threads;
        const seen = new Set(current.map((t) => t.id));
        const fresh = mapped.filter((t) => !seen.has(t.id));
        if (fresh.length > 0) setThreads([...current, ...fresh]);
      }
      setHasMore(dbThreads.length === PAGE_SIZE);
    } catch (err) {
      console.error("Failed to load more threads:", err);
    } finally {
      setLoadingMore(false);
    }
  }, [hasAccount, listAccountId, activeLabel, activeCategory, threads, loadingMore, hasMore, setThreads, mapDbThreads]);

  useEffect(() => {
    loadThreads();
  }, [loadThreads]);

  // Stable thread ID key — only changes when the actual set of thread IDs changes, not on every array reference
  const threadIdKey = useMemo(() => threads.map((t) => t.id).join(","), [threads]);

  // Load all thread metadata (categories, unread counts, follow-ups, bundles) in one coordinated effect
  useEffect(() => {
    let cancelled = false;

    if (!activeAccountId) {
      setCategoryMap(new Map());
      setCategoryUnreadCounts(new Map());
      setFollowUpThreadIds(new Set());
      setBundleRules([]);
      setHeldThreadIds(new Set());
      setBundleSummaries(new Map());
      return;
    }

    const threadIds = threadIdKey ? threadIdKey.split(",") : [];
    const isInbox = activeLabel === "inbox";
    const isAllCategory = activeCategory === "All";

    const loadMetadata = async () => {
      try {
        // Build all promises based on current view
        const promises: Promise<void>[] = [];

        // Categories (only for inbox "All" tab with threads)
        if (isInbox && isAllCategory && threadIds.length > 0) {
          promises.push(
            getCategoriesForThreads(activeAccountId, threadIds).then((result) => {
              if (!cancelled) setCategoryMap(result);
            }),
          );
        } else {
          setCategoryMap(new Map());
        }

        // Unread counts (only for inbox)
        if (isInbox) {
          promises.push(
            getCategoryUnreadCounts(activeAccountId).then((result) => {
              if (!cancelled) setCategoryUnreadCounts(result);
            }),
          );
        } else {
          setCategoryUnreadCounts(new Map());
        }

        // Follow-up indicators
        if (threadIds.length > 0) {
          promises.push(
            getActiveFollowUpThreadIds(activeAccountId, threadIds).then((result) => {
              if (!cancelled) setFollowUpThreadIds(result);
            }).catch(() => {
              if (!cancelled) setFollowUpThreadIds(new Set());
            }),
          );
        } else {
          setFollowUpThreadIds(new Set());
        }

        // Bundle rules + held threads (only for inbox)
        if (isInbox) {
          promises.push(
            getBundleRules(activeAccountId).then(async (rules) => {
              if (cancelled) return;
              const bundled = rules.filter((r) => r.is_bundled);
              setBundleRules(bundled);
              // Batch-fetch all summaries in 2 queries instead of 2N
              if (bundled.length > 0) {
                const summaries = await getBundleSummaries(activeAccountId, bundled.map((r) => r.category)).catch(() => new Map());
                if (!cancelled) setBundleSummaries(summaries);
              } else {
                if (!cancelled) setBundleSummaries(new Map());
              }
            }).catch(() => {
              if (!cancelled) setBundleRules([]);
            }),
          );
          promises.push(
            getHeldThreadIds(activeAccountId).then((result) => {
              if (!cancelled) setHeldThreadIds(result);
            }).catch(() => {
              if (!cancelled) setHeldThreadIds(new Set());
            }),
          );
        } else {
          setBundleRules([]);
          setHeldThreadIds(new Set());
          setBundleSummaries(new Map());
        }

        await Promise.all(promises);
      } catch (err) {
        console.error("Failed to load thread metadata:", err);
      }
    };

    loadMetadata();
    return () => { cancelled = true; };
  }, [threadIdKey, listVersion, activeLabel, activeCategory, activeAccountId]);

  // Another account or folder: its groups start closed
  useEffect(() => {
    return () => {
      setExpandedBundles(new Set());
      setBundlePages(new Map());
      setLoadedBundles(new Map());
      useThreadStore.getState().setBundleThreads([]);
    };
  }, [activeAccountId, activeLabel, activeCategory]);

  // The threads of the opened groups come from the database, not from the
  // list: they can all be older than the page the list has loaded.
  useEffect(() => {
    if (!activeAccountId || bundlePages.size === 0) return;
    let cancelled = false;
    void Promise.all(
      [...bundlePages].map(async ([category, pages]) => {
        try {
          const limit = pages * PAGE_SIZE;
          // One more than shown tells whether there are others
          const rows = await getThreadsForCategory(activeAccountId, category, limit + 1, 0);
          const found = await mapDbThreads(rows.slice(0, limit));
          const ids = found.map((t) => t.id);
          const followUps = await getActiveFollowUpThreadIds(activeAccountId, ids).catch(() => new Set<string>());
          return { category, found, loaded: { ids: new Set(ids), followUps, hasMore: rows.length > limit, failed: false } };
        } catch (err) {
          console.error(`Failed to load the ${category} group:`, err);
          return { category, found: [], loaded: { ids: new Set<string>(), followUps: new Set<string>(), hasMore: false, failed: true } };
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      useThreadStore.getState().setBundleThreads(results.flatMap((r) => r.found));
      setLoadedBundles(new Map(results.map((r) => [r.category, r.loaded])));
    });
    return () => { cancelled = true; };
  }, [activeAccountId, bundlePages, listVersion, mapDbThreads]);

  const toggleBundle = (category: string) => {
    setExpandedBundles((prev) => {
      const next = new Set(prev);
      if (next.has(category)) next.delete(category);
      else next.add(category);
      return next;
    });
    setBundlePages((prev) => (prev.has(category) ? prev : new Map(prev).set(category, 1)));
  };

  // A thread opened from the "Prioritarie" section must not pull the list
  // down to that thread's own row: the section, at the top, would scroll away.
  const openedFromPriorityRef = useRef<string | null>(null);
  const handlePriorityOpen = useCallback((thread: Thread) => {
    if (thread.id !== selectedThreadId) openedFromPriorityRef.current = thread.id;
    handleThreadClick(thread);
  }, [handleThreadClick, selectedThreadId]);

  // Auto-scroll selected thread into view (triggered by keyboard navigation)
  useEffect(() => {
    const fromPriority = openedFromPriorityRef.current === selectedThreadId;
    openedFromPriorityRef.current = null;
    if (fromPriority) return;
    if (!selectedThreadId || !scrollContainerRef.current) return;
    const el = scrollContainerRef.current.querySelector(`[data-thread-id="${CSS.escape(selectedThreadId)}"]`);
    if (el) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [selectedThreadId]);

  // Listen for sync completion to reload (debounced to avoid waterfall from multiple emitters)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const handler = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => loadThreads(), 500);
    };
    window.addEventListener("velo-sync-done", handler);
    return () => {
      window.removeEventListener("velo-sync-done", handler);
      if (timer) clearTimeout(timer);
    };
  }, [loadThreads, activeAccountId, activeLabel]);

  // Infinite scroll: load more when near bottom
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = container;
      if (scrollHeight - scrollTop - clientHeight < 200) {
        loadMore();
      }
    };

    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => container.removeEventListener("scroll", handleScroll);
  }, [loadMore]);

  return (
    <div
      ref={listRef}
      className={`flex flex-col bg-bg-primary border-r border-border-primary glass-panel ${
        readingPanePosition === "right"
          ? "min-w-[240px] shrink-0"
          : readingPanePosition === "bottom"
            ? "w-full border-b border-border-primary h-[40%] min-h-[200px]"
            : "w-full flex-1"
      }`}
      style={readingPanePosition === "right" && width ? { width } : undefined}
    >
      {/* Header */}
      <div className="px-4 py-2 border-b border-border-primary flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold text-text-primary capitalize flex items-center gap-1.5">
            {isSmartFolder && <FolderSearch size={14} className="text-accent shrink-0" />}
            {isSmartFolder
              ? activeSmartFolder?.name ?? "Cartella smart"
              : activeLabel === "inbox" && inboxViewMode === "split" && activeCategory !== "All"
                ? `Posta in arrivo — ${CATEGORY_LABELS[activeCategory] ?? activeCategory}`
                : LABEL_MAP[activeLabel] !== undefined
                  ? LABEL_NAMES[activeLabel] ?? activeLabel
                  : userLabels.find((l) => l.id === activeLabel)?.name ?? activeLabel}
          </h2>
          <span className="text-xs text-text-tertiary">
            {filteredThreads.length} {filteredThreads.length !== 1 ? "conversazioni" : "conversazione"}
          </span>
        </div>
        <select
          value={readFilter}
          onChange={(e) => setReadFilter(e.target.value as "all" | "read" | "unread")}
          className="text-xs bg-bg-tertiary text-text-secondary px-2 py-1 rounded border border-border-primary"
        >
          <option value="all">Tutte</option>
          <option value="unread">Non lette</option>
          <option value="read">Lette</option>
        </select>
      </div>

      {/* Category tabs (inbox + split mode only) */}
      {activeLabel === "inbox" && inboxViewMode === "split" && (
        <CategoryTabs
          activeCategory={activeCategory}
          onCategoryChange={setActiveCategory}
          unreadCounts={Object.fromEntries(categoryUnreadCounts)}
        />
      )}

      {/* Multi-select action bar */}
      <CSSTransition nodeRef={multiSelectBarRef} in={multiSelectCount > 0} timeout={150} classNames="slide-down" unmountOnExit>
        <div ref={multiSelectBarRef} className="px-3 py-2 border-b border-border-primary bg-accent/5 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-text-primary">
              {multiSelectCount} {multiSelectCount === 1 ? "selezionata" : "selezionate"}
            </span>
            {multiSelectCount < filteredThreads.length && (
              <button
                onClick={selectAll}
                className="text-xs text-accent hover:text-accent-hover transition-colors"
              >
                Seleziona tutto
              </button>
            )}
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={handleBulkArchive}
              title="Archivia selezionate"
              className="p-1.5 text-text-secondary hover:text-text-primary hover:bg-bg-hover rounded transition-colors"
            >
              <Archive size={14} />
            </button>
            <button
              onClick={handleBulkDelete}
              title="Elimina selezionate"
              className="p-1.5 text-text-secondary hover:text-error hover:bg-bg-hover rounded transition-colors"
            >
              <Trash2 size={14} />
            </button>
            <button
              onClick={handleBulkSpam}
              title={activeLabel === "spam" ? "Non è indesiderata" : "Segnala come indesiderata"}
              className="p-1.5 text-text-secondary hover:text-text-primary hover:bg-bg-hover rounded transition-colors"
            >
              <Ban size={14} />
            </button>
            <button
              onClick={clearMultiSelect}
              title="Annulla selezione"
              className="p-1.5 text-text-secondary hover:text-text-primary hover:bg-bg-hover rounded transition-colors"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      </CSSTransition>

      {/* Thread list */}
      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto">
        {/* Threads that wait for an answer (inbox only, not while searching), also above an empty list */}
        {activeLabel === "inbox" && (activeCategory === "All" || activeCategory === "Primary")
          && searchResults === null && searchThreadIds === null && (
          <PrioritySection accountId={listAccountId} readFilter={readFilter} onOpen={handlePriorityOpen} />
        )}
        {isLoading && threads.length === 0 ? (
          <EmailListSkeleton />
        ) : filteredThreads.length === 0 && (!showBundles || bundleRules.length === 0) ? (
          <EmptyStateForContext
            searchQuery={searchQuery}
            activeAccountId={activeAccountId}
            activeLabel={activeLabel}
            readFilter={readFilter}
            activeCategory={activeCategory}
          />
        ) : (
          <>
            {/* Bundle rows for "All" inbox view */}
            {showBundles && bundleRules.map((rule) => {
              const summary = bundleSummaries.get(rule.category);
              const loaded = loadedBundles.get(rule.category);
              const inBundle = loaded ? bundleThreads.filter((t) => loaded.ids.has(t.id)) : [];
              // Once it is all here, what is shown is what is counted (one just archived is gone)
              const count = loaded && !loaded.failed && !loaded.hasMore ? inBundle.length : (summary?.count ?? 0);
              if (!summary || count === 0) return null;
              const isExpanded = expandedBundles.has(rule.category);
              const bundledThreads = inBundle.filter(
                (t) => readFilter === "all" || t.isRead === (readFilter === "read"),
              );
              return (
                <div key={`bundle-${rule.category}`}>
                  <button
                    onClick={() => toggleBundle(rule.category)}
                    aria-expanded={isExpanded}
                    className="w-full text-left px-4 py-3 border-b border-border-secondary hover:bg-bg-hover transition-colors flex items-center gap-3"
                  >
                    <div className="w-9 h-9 rounded-full bg-accent/15 flex items-center justify-center shrink-0">
                      <Package size={16} className="text-accent" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-text-primary">
                          {rule.category}
                        </span>
                        <span className="text-xs bg-accent/15 text-accent px-1.5 rounded-full">
                          {count}
                        </span>
                      </div>
                      <span className="text-xs text-text-tertiary truncate block mt-0.5">
                        {summary.latestSender && `${summary.latestSender}: `}{summary.latestSubject ?? ""}
                      </span>
                    </div>
                    <ChevronRight
                      size={14}
                      className={`text-text-tertiary transition-transform shrink-0 ${isExpanded ? "rotate-90" : ""}`}
                    />
                  </button>
                  {isExpanded && bundledThreads.map((thread) => (
                    <div key={thread.id} className="pl-4">
                      <ThreadCard
                        thread={thread}
                        isSelected={thread.id === selectedThreadId}
                        onClick={handleThreadClick}
                        onContextMenu={handleThreadContextMenu}
                        category={rule.category}
                        hasFollowUp={loaded?.followUps.has(thread.id) ?? false}
                        aiSummary={listSummaries.get(thread.id)}
                      />
                    </div>
                  ))}
                  {isExpanded && bundledThreads.length === 0 && (
                    <div className="px-4 py-3 text-center text-xs text-text-tertiary border-b border-border-secondary">
                      {!loaded
                        ? "Caricamento..."
                        : loaded.failed
                          ? "Non è stato possibile caricare queste email"
                          : readFilter === "unread" ? "Nessuna email non letta" : "Nessuna email letta"}
                    </div>
                  )}
                  {isExpanded && loaded?.hasMore && (
                    <button
                      onClick={() =>
                        setBundlePages((prev) => new Map(prev).set(rule.category, (prev.get(rule.category) ?? 1) + 1))
                      }
                      className="w-full px-4 py-2 text-center text-xs text-accent hover:bg-bg-hover border-b border-border-secondary transition-colors"
                    >
                      Mostra altre
                    </button>
                  )}
                </div>
              );
            })}
            {visibleThreads.map((thread, idx) => {
              const prevThread = idx > 0 ? visibleThreads[idx - 1] : undefined;
              const showDivider = prevThread?.isPinned && !thread.isPinned;
              return (
                <div
                  key={thread.id}
                  data-thread-id={thread.id}
                  className={idx < 15 ? "stagger-in" : undefined}
                  style={idx < 15 ? { animationDelay: `${idx * 30}ms` } : undefined}
                >
                  {showDivider && (
                    <div className="px-4 py-1.5 text-xs font-medium text-text-tertiary uppercase tracking-wider bg-bg-tertiary/50 border-b border-border-secondary">
                      Altre email
                    </div>
                  )}
                  <ThreadCard
                    thread={thread}
                    isSelected={thread.id === selectedThreadId}
                    onClick={handleThreadClick}
                    onContextMenu={handleThreadContextMenu}
                    category={categoryMap.get(thread.id)}
                    showCategoryBadge={activeLabel === "inbox" && activeCategory === "All"}
                    hasFollowUp={followUpThreadIds.has(thread.id)}
                    aiSummary={listSummaries.get(thread.id)}
                  />
                </div>
              );
            })}
            {loadingMore && (
              <div className="px-4 py-3 text-center text-xs text-text-tertiary">
                Caricamento altre conversazioni...
              </div>
            )}
            {!hasMore && threads.length > PAGE_SIZE && (
              <div className="px-4 py-3 text-center text-xs text-text-tertiary">
                Tutte le conversazioni sono state caricate
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function EmptyStateForContext({
  searchQuery,
  activeAccountId,
  activeLabel,
  readFilter,
  activeCategory,
}: {
  searchQuery: string | null;
  activeAccountId: string | null;
  activeLabel: string;
  readFilter: string;
  activeCategory: string;
}) {
  if (searchQuery) {
    return <EmptyState illustration={NoSearchResultsIllustration} title="Nessun risultato" subtitle="Prova con un altro termine di ricerca" />;
  }
  if (readFilter !== "all") {
    return <EmptyState icon={Filter} title={readFilter === "unread" ? "Nessuna email non letta" : "Nessuna email letta"} subtitle="Prova a cambiare il filtro" />;
  }
  if (!activeAccountId) {
    return <EmptyState illustration={NoAccountIllustration} title="Nessun account collegato" subtitle="Aggiungi un account per iniziare" />;
  }

  switch (activeLabel) {
    case "inbox":
      if (activeCategory !== "All") {
        const categoryMessages: Record<string, { title: string; subtitle: string }> = {
          Primary: { title: "Principale è vuota", subtitle: "Nessuna conversazione importante" },
          Updates: { title: "Nessun aggiornamento", subtitle: "Qui compaiono notifiche e email transazionali" },
          Promotions: { title: "Nessuna promozione", subtitle: "Qui compaiono email di marketing e promozionali" },
          Social: { title: "Nessuna email social", subtitle: "Qui compaiono le notifiche dei social network" },
          Newsletters: { title: "Nessuna newsletter", subtitle: "Qui compaiono newsletter e iscrizioni" },
        };
        const msg = categoryMessages[activeCategory];
        if (msg) return <EmptyState illustration={InboxClearIllustration} title={msg.title} subtitle={msg.subtitle} />;
      }
      return <EmptyState illustration={InboxClearIllustration} title="Sei in pari" subtitle="Nessuna nuova conversazione" />;
    case "starred":
      return <EmptyState illustration={GenericEmptyIllustration} title="Nessuna conversazione speciale" subtitle="Contrassegna le email come Speciali per trovarle qui" />;
    case "snoozed":
      return <EmptyState illustration={GenericEmptyIllustration} title="Nessuna email posticipata" subtitle="Le email posticipate compariranno qui" />;
    case "sent":
      return <EmptyState illustration={GenericEmptyIllustration} title="Nessun messaggio inviato" />;
    case "drafts":
      return <EmptyState illustration={GenericEmptyIllustration} title="Nessuna bozza" />;
    case "trash":
      return <EmptyState illustration={GenericEmptyIllustration} title="Il cestino è vuoto" />;
    case "spam":
      return <EmptyState illustration={GenericEmptyIllustration} title="Nessuna posta indesiderata" subtitle="Tutto a posto!" />;
    case "all":
      return <EmptyState illustration={GenericEmptyIllustration} title="Ancora nessuna email" />;
    default:
      if (activeLabel.startsWith("smart-folder:")) {
        return <EmptyState icon={FolderSearch} title="Nessuna email corrispondente" subtitle="Prova a modificare la ricerca della cartella smart" />;
      }
      return <EmptyState illustration={GenericEmptyIllustration} title="Niente da vedere" subtitle="Nessuna conversazione con questa etichetta" />;
  }
}
