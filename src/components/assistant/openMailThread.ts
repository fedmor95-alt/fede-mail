import { navigateBack, navigateToThread } from "@/router/navigate";
import { getThreadById, getThreadLabelIds } from "@/services/db/threads";
import { useThreadStore, type Thread } from "@/stores/threadStore";

/** True in the window that shows one conversation on its own: it has no mail list to move in. */
export function isThreadWindow(): boolean {
  const params = new URLSearchParams(window.location.search);
  return params.has("thread") && params.has("account");
}

/** A conversation in a window of its own (the same window if it is already open). */
async function openInOwnWindow(thread: Pick<Thread, "id" | "accountId" | "subject">): Promise<void> {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const label = `thread-${thread.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const existing = await WebviewWindow.getByLabel(label);
  if (existing) {
    await existing.setFocus();
    return;
  }
  const win = new WebviewWindow(label, {
    url: `index.html?thread=${encodeURIComponent(thread.id)}&account=${encodeURIComponent(thread.accountId)}`,
    title: thread.subject ?? "Conversazione",
    width: 800,
    height: 700,
    center: true,
    dragDropEnabled: false,
  });
  win.once("tauri://error", (e) => {
    console.error("Failed to create pop-out window:", e);
  });
}

/**
 * Opens a conversation the way the app does from a list of related mail: in
 * the reading pane, adding it to the list when it is not among the loaded
 * ones. In the single-conversation window it opens in a window of its own.
 * Returns false when the conversation is no longer there or cannot be opened.
 */
export async function openMailThread(accountId: string, threadId: string): Promise<boolean> {
  try {
    const { threads, threadMap, setThreads } = useThreadStore.getState();
    const loaded = threadMap.get(threadId);
    const known = loaded && loaded.accountId === accountId ? loaded : null;

    if (isThreadWindow()) {
      const row = known ? null : await getThreadById(accountId, threadId);
      if (!known && !row) return false;
      await openInOwnWindow(known ?? { id: threadId, accountId, subject: row?.subject ?? null });
      return true;
    }

    if (known) {
      navigateToThread(threadId);
      return true;
    }
    const row = await getThreadById(accountId, threadId);
    if (!row) return false;
    const labelIds = await getThreadLabelIds(accountId, threadId);
    const thread: Thread = {
      id: row.id,
      accountId: row.account_id,
      subject: row.subject,
      snippet: row.snippet,
      lastMessageAt: row.last_message_at ?? 0,
      messageCount: row.message_count,
      isRead: row.is_read === 1,
      isStarred: row.is_starred === 1,
      isPinned: row.is_pinned === 1,
      isMuted: row.is_muted === 1,
      hasAttachments: row.has_attachments === 1,
      labelIds,
      fromName: row.from_name,
      fromAddress: row.from_address,
    };
    setThreads([...threads.filter((t) => t.id !== threadId), thread]);
    navigateToThread(threadId);
    return true;
  } catch (err) {
    console.error("Failed to open the conversation:", err);
    return false;
  }
}

/** Closes the open conversation and goes back to the list it was opened from. */
export function closeMailThread(): void {
  navigateBack();
}
