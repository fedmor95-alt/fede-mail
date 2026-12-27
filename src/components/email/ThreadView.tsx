import { Fragment, useEffect, useState, useRef, useCallback, lazy, Suspense } from "react";
import { MessageItem } from "./MessageItem";
import { ActionBar } from "./ActionBar";
import { type DbMessage } from "@/services/db/messages";
import { getMessagesWithBodies } from "@/services/messageBodies";
import { useAccountStore } from "@/stores/accountStore";
import { useUIStore } from "@/stores/uiStore";
import { useThreadStore, type Thread } from "@/stores/threadStore";
import { useComposerStore } from "@/stores/composerStore";
import { isReplyTo } from "@/stores/composerDockStore";
import { openReply } from "@/services/composer/openReply";
import { ComposerSlot } from "@/components/composer/ComposerSlot";
import { useContextMenuStore } from "@/stores/contextMenuStore";
import { markThreadRead } from "@/services/emailActions";
import { getSetting } from "@/services/db/settings";
import { getAllowlistedSenders } from "@/services/db/imageAllowlist";
import { VolumeX } from "lucide-react";
import { escapeHtml, sanitizeHtml } from "@/utils/sanitize";
import { buildForwardQuote, buildQuote } from "@/utils/quoteHtml";
import { imagesWereShown, stripRemoteImages } from "@/utils/imageBlocker";
import { isNoReplyAddress } from "@/utils/noReply";
import { ThreadSummary } from "./ThreadSummary";
import { ThreadSubjectText } from "./ThreadSubjectText";
import { SmartReplySuggestions } from "./SmartReplySuggestions";
import { ThreadSidePanels, shownSidePanels } from "./ThreadSidePanels";
import { replyWithDraft } from "@/components/assistant/replyHandoff";
import { useAiFeature } from "@/hooks/useAiFeature";
import { AiTaskExtractDialog } from "@/components/tasks/AiTaskExtractDialog";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { MessageSkeleton } from "@/components/ui/Skeleton";
import { RawMessageModal } from "./RawMessageModal";

// Pulls in the TipTap editor; fetched in the background when a thread opens.
const InlineReply = lazy(() => import("./InlineReply").then((m) => ({ default: m.InlineReply })));

interface ThreadViewProps {
  thread: Thread;
  /**
   * Whether the assistant can be offered, when the caller already knows: this
   * view is rebuilt for every conversation, and finding it out again each
   * time would show the conversation first without the assistant.
   */
  assistantUsable?: boolean;
}

async function handlePopOut(thread: Thread) {
  try {
    const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
    const windowLabel = `thread-${thread.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const url = `index.html?thread=${encodeURIComponent(thread.id)}&account=${encodeURIComponent(thread.accountId)}`;

    // Check if window already exists
    const existing = await WebviewWindow.getByLabel(windowLabel);
    if (existing) {
      await existing.setFocus();
      return;
    }

    const win = new WebviewWindow(windowLabel, {
      url,
      title: thread.subject ?? "Conversazione",
      width: 800,
      height: 700,
      center: true,
      dragDropEnabled: false,
    });

    win.once("tauri://error", (e) => {
      console.error("Failed to create pop-out window:", e);
    });
  } catch (err) {
    console.error("Failed to open pop-out window:", err);
  }
}

/** Download the bodies of the threads around the open one, so arrow-key
 * navigation shows them without waiting for the network. */
function prefetchNeighbours(threadId: string) {
  const { threads } = useThreadStore.getState();
  const idx = threads.findIndex((t) => t.id === threadId);
  if (idx === -1) return;
  for (const t of [threads[idx + 1], threads[idx + 2], threads[idx - 1]]) {
    if (t) getMessagesWithBodies(t.accountId, t.id).catch(() => {});
  }
}

export function ThreadView({ thread, assistantUsable: assistantKnownUsable }: ThreadViewProps) {
  const storeAccountId = useAccountStore((s) => s.activeAccountId);
  // Everything in the reader acts on the account that owns the thread.
  const activeAccountId = thread.accountId || storeAccountId;
  const contactSidebarVisible = useUIStore((s) => s.contactSidebarVisible);
  const taskSidebarVisible = useUIStore((s) => s.taskSidebarVisible);
  const assistantPanelVisible = useUIStore((s) => s.assistantPanelVisible);
  const toggleSidePanel = useUIStore((s) => s.toggleSidePanel);
  const assistantFoundUsable = useAiFeature("assistant_panel");
  const assistantUsable = assistantKnownUsable ?? assistantFoundUsable;
  const [showTaskExtract, setShowTaskExtract] = useState(false);
  const [messages, setMessages] = useState<DbMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const markedReadRef = useRef<{ id: string; attempts: number } | null>(null);
  // null = not yet loaded; defer iframe rendering until setting is known
  const [blockImages, setBlockImages] = useState<boolean | null>(null);
  const [allowlistedSenders, setAllowlistedSenders] = useState<Set<string>>(new Set());

  // Preload settings eagerly on mount (parallel with message loading)
  useEffect(() => {
    getSetting("block_remote_images").then((val) => setBlockImages(val !== "false"));
  }, []);

  // Load messages (from the thread's own account; ignore late results after
  // the user has moved on to another thread)
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setMessages([]);
    getMessagesWithBodies(thread.accountId, thread.id)
      .then((msgs) => { if (!cancelled) setMessages(msgs); })
      .catch(console.error)
      .finally(() => {
        if (cancelled) return;
        setLoading(false);
        prefetchNeighbours(thread.id);
      });
    return () => { cancelled = true; };
  }, [thread.accountId, thread.id]);

  // Check per-sender allowlist (single batch query instead of N queries)
  useEffect(() => {
    if (!activeAccountId || messages.length === 0) return;
    let cancelled = false;

    const senders: string[] = [];
    for (const msg of messages) {
      if (msg.from_address) senders.push(msg.from_address);
    }
    const uniqueSenders = [...new Set(senders)];

    getAllowlistedSenders(activeAccountId, uniqueSenders).then((allowed) => {
      if (!cancelled) setAllowlistedSenders(allowed);
    });

    return () => { cancelled = true; };
  }, [activeAccountId, messages]);

  // Auto-mark unread threads as read when opened (respects mark-as-read setting).
  // Uses the thread's own account (unified inbox), and if a list reload flips
  // the open thread back to unread, marks it once more.
  const markAsReadBehavior = useUIStore((s) => s.markAsReadBehavior);
  useEffect(() => {
    if (thread.isRead || markAsReadBehavior === "manual") return;
    const prev = markedReadRef.current;
    const attempts = prev?.id === thread.id ? prev.attempts : 0;
    if (attempts >= 2) {
      console.warn(`[markRead] ${thread.id} still unread after ${attempts} attempts`);
      return;
    }

    const markRead = () => {
      markedReadRef.current = { id: thread.id, attempts: attempts + 1 };
      console.info(`[markRead] ${thread.accountId} ${thread.id} attempt ${attempts + 1}`);
      markThreadRead(thread.accountId, thread.id, [], true, { undoable: false })
        .then((r) => {
          if (!r.success) console.warn(`[markRead] ${thread.id} failed: ${r.error}`);
          else if (r.queued) console.warn(`[markRead] ${thread.id} queued for retry`);
        })
        .catch((err) => console.error("[markRead] failed:", err));
    };

    if (markAsReadBehavior === "2s") {
      const timer = setTimeout(markRead, 2000);
      return () => clearTimeout(timer);
    }

    // instant
    markRead();
  }, [thread.accountId, thread.id, thread.isRead, markAsReadBehavior]);

  // The reply is written among the messages, after the one it answers.
  const replyOpen = useComposerStore((s) => isReplyTo(s, thread.accountId, thread.id));
  const answeredId = useComposerStore((s) => s.inReplyToMessageId);
  const openMenu = useContextMenuStore((s) => s.openMenu);
  const defaultReplyMode = useUIStore((s) => s.defaultReplyMode);
  const lastMessage = messages[messages.length - 1];

  const handleReply = useCallback(() => {
    if (!lastMessage) return;
    const replyTo = lastMessage.reply_to ?? lastMessage.from_address;
    openReply({
      mode: "reply",
      to: replyTo ? [replyTo] : [],
      subject: `Re: ${lastMessage.subject ?? ""}`,
      bodyHtml: buildQuote(lastMessage),
      threadId: lastMessage.thread_id,
      threadAccountId: lastMessage.account_id,
      inReplyToMessageId: lastMessage.id,
    });
  }, [lastMessage]);

  const handleReplyAll = useCallback(() => {
    if (!lastMessage) return;
    const replyTo = lastMessage.reply_to ?? lastMessage.from_address;
    const allRecipients = new Set<string>();
    if (replyTo) allRecipients.add(replyTo);
    if (lastMessage.to_addresses) {
      lastMessage.to_addresses.split(",").forEach((a) => allRecipients.add(a.trim()));
    }
    const ccList: string[] = [];
    if (lastMessage.cc_addresses) {
      lastMessage.cc_addresses.split(",").forEach((a) => ccList.push(a.trim()));
    }
    openReply({
      mode: "replyAll",
      to: Array.from(allRecipients),
      cc: ccList,
      subject: `Re: ${lastMessage.subject ?? ""}`,
      bodyHtml: buildQuote(lastMessage),
      threadId: lastMessage.thread_id,
      threadAccountId: lastMessage.account_id,
      inReplyToMessageId: lastMessage.id,
    });
  }, [lastMessage]);

  const handleForward = useCallback(() => {
    if (!lastMessage) return;
    openReply({
      mode: "forward",
      to: [],
      subject: `Fwd: ${lastMessage.subject ?? ""}`,
      bodyHtml: buildForwardQuote(lastMessage),
      threadId: lastMessage.thread_id,
      threadAccountId: lastMessage.account_id,
      inReplyToMessageId: lastMessage.id,
    });
  }, [lastMessage]);

  // A draft written by the assistant: the reply opens with it, to be read
  // and changed before anything is sent.
  const handleUseAssistantDraft = useCallback((draft: string) => {
    if (!lastMessage) return "Non c'è un messaggio a cui rispondere.";
    return replyWithDraft(lastMessage, draft, buildQuote(lastMessage));
  }, [lastMessage]);

  const handlePrint = useCallback(() => {
    if (messages.length === 0) return;
    const iframe = document.createElement("iframe");
    iframe.style.position = "fixed";
    iframe.style.left = "-9999px";
    iframe.style.top = "-9999px";
    iframe.style.width = "0";
    iframe.style.height = "0";
    document.body.appendChild(iframe);

    const doc = iframe.contentDocument ?? iframe.contentWindow?.document;
    if (!doc) { document.body.removeChild(iframe); return; }

    const messagesHtml = messages.map((msg) => {
      const date = new Date(msg.date).toLocaleString();
      const from = msg.from_name
        ? `${escapeHtml(msg.from_name)} &lt;${escapeHtml(msg.from_address ?? "")}&gt;`
        : escapeHtml(msg.from_address ?? "Sconosciuto");
      const to = escapeHtml(msg.to_addresses ?? "");
      // On paper as on screen: images kept back there are not fetched for the print either.
      const hideImages =
        blockImages !== false && !allowlistedSenders.has(msg.from_address ?? "") && !imagesWereShown(msg.id);
      const html = msg.body_html ? sanitizeHtml(msg.body_html) : escapeHtml(msg.body_text ?? "");
      const body = hideImages ? stripRemoteImages(html) : html;
      return `
        <div style="margin-bottom:24px;padding-bottom:16px;border-bottom:1px solid #e5e5e5">
          <div style="margin-bottom:8px;color:#666;font-size:12px">
            <strong>Da:</strong> ${from}<br/>
            <strong>A:</strong> ${to}<br/>
            <strong>Data:</strong> ${date}
          </div>
          <div>${body}</div>
        </div>`;
    }).join("");

    const safeSubject = escapeHtml(thread.subject ?? "");
    doc.open();
    doc.write(`<!DOCTYPE html><html><head><title>${safeSubject || "Email"}</title>
      <style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:800px;margin:20px auto;color:#333;font-size:14px}
      h1{font-size:18px;margin-bottom:8px}img{max-width:100%}</style></head>
      <body><h1>${safeSubject || "(Nessun oggetto)"}</h1>${messagesHtml}</body></html>`);
    doc.close();

    iframe.contentWindow?.focus();
    iframe.contentWindow?.print();
    setTimeout(() => document.body.removeChild(iframe), 1000);
  }, [messages, thread.subject, blockImages, allowlistedSenders]);

  // Message-level keyboard navigation (ArrowUp / ArrowDown)
  const [focusedMsgIdx, setFocusedMsgIdx] = useState(-1);
  const messageRefs = useRef<(HTMLDivElement | null)[]>([]);

  // Reset focused index when thread changes
  useEffect(() => {
    setFocusedMsgIdx(-1);
  }, [thread.id]);

  // Scroll focused message into view
  useEffect(() => {
    if (focusedMsgIdx >= 0 && messageRefs.current[focusedMsgIdx]) {
      messageRefs.current[focusedMsgIdx]!.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [focusedMsgIdx]);

  // Arrow key handler for message navigation (only in full-screen thread view)
  // In split-pane mode, arrows navigate the thread list instead (handled by useKeyboardShortcuts)
  const readingPanePosition = useUIStore((s) => s.readingPanePosition);
  useEffect(() => {
    if (readingPanePosition !== "hidden") return;

    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const isInputFocused =
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable;
      if (isInputFocused) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setFocusedMsgIdx((prev) => {
          const next = prev + 1;
          return next < messages.length ? next : prev;
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setFocusedMsgIdx((prev) => {
          const next = prev - 1;
          return next >= 0 ? next : prev;
        });
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [messages.length, readingPanePosition]);

  const [rawMessageTarget, setRawMessageTarget] = useState<{
    messageId: string;
    accountId: string;
  } | null>(null);

  // Listen for "View Source" event from context menu
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as {
        messageId: string;
        accountId: string;
      };
      setRawMessageTarget(detail);
    };
    window.addEventListener("velo-view-raw-message", handler);
    return () => window.removeEventListener("velo-view-raw-message", handler);
  }, []);

  // Listen for extract-task event from keyboard shortcut
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as { threadId: string } | undefined;
      if (detail?.threadId === thread.id) {
        setShowTaskExtract(true);
      }
    };
    window.addEventListener("velo-extract-task", handler);
    return () => window.removeEventListener("velo-extract-task", handler);
  }, [thread.id]);

  const handleMessageContextMenu = useCallback((e: React.MouseEvent, msg: DbMessage) => {
    e.preventDefault();
    openMenu("message", { x: e.clientX, y: e.clientY }, {
      messageId: msg.id,
      threadId: msg.thread_id,
      accountId: msg.account_id,
      fromAddress: msg.from_address,
      fromName: msg.from_name,
      replyTo: msg.reply_to,
      toAddresses: msg.to_addresses,
      ccAddresses: msg.cc_addresses,
      subject: msg.subject,
      date: msg.date,
      bodyHtml: msg.body_html,
      bodyText: msg.body_text,
    });
  }, [openMenu]);

  const handleExport = useCallback(async () => {
    if (messages.length === 0) return;
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const { writeTextFile } = await import("@tauri-apps/plugin-fs");

      const emlParts = messages.map((msg) => {
        const date = new Date(msg.date).toUTCString();
        const from = msg.from_name
          ? `${msg.from_name} <${msg.from_address}>`
          : (msg.from_address ?? "");
        const lines = [
          `From: ${from}`,
          `To: ${msg.to_addresses ?? ""}`,
          msg.cc_addresses ? `Cc: ${msg.cc_addresses}` : null,
          `Subject: ${msg.subject ?? ""}`,
          `Date: ${date}`,
          `Message-ID: <${msg.id}>`,
          `MIME-Version: 1.0`,
          `Content-Type: text/html; charset=UTF-8`,
          ``,
          msg.body_html ?? msg.body_text ?? "",
        ].filter((l): l is string => l !== null);
        return lines.join("\r\n");
      });

      const content = emlParts.join("\r\n\r\n");
      const defaultName = `${(thread.subject ?? "email").replace(/[^a-zA-Z0-9_-]/g, "_")}.eml`;

      const filePath = await save({
        defaultPath: defaultName,
        filters: [{ name: "Email", extensions: ["eml"] }],
      });
      if (filePath) {
        await writeTextFile(filePath, content);
      }
    } catch (err) {
      console.error("Failed to export thread:", err);
    }
  }, [messages, thread.subject]);

  const answeredMessageId = messages.some((m) => m.id === answeredId) ? answeredId : lastMessage?.id;

  if (loading) {
    return (
      <div className="flex flex-col h-full">
        <MessageSkeleton />
        <MessageSkeleton />
        <MessageSkeleton />
      </div>
    );
  }

  // Detect no-reply senders — disable reply buttons but still allow forward
  const noReply = isNoReplyAddress(lastMessage?.reply_to ?? lastMessage?.from_address);

  // Get the primary sender for the contact sidebar
  const primarySender = lastMessage?.from_address ?? null;
  const primarySenderName = lastMessage?.from_name ?? null;

  // The panels of the right slot: one in front, the others behind its tabs.
  const sidePanels = activeAccountId
    ? shownSidePanels(
        { assistant: assistantPanelVisible, contact: contactSidebarVisible, tasks: taskSidebarVisible },
        { assistant: assistantUsable, contact: !!primarySender },
      )
    : [];

  return (
    <div className="flex h-full @container relative">
      <div className="flex flex-col flex-1 min-w-0">
        {/* Unified action bar */}
        <ActionBar
          thread={thread}
          messages={messages}
          noReply={noReply}
          defaultReplyMode={defaultReplyMode}
          contactSidebarVisible={contactSidebarVisible}
          taskSidebarVisible={taskSidebarVisible}
          assistantPanelVisible={assistantPanelVisible}
          onReply={handleReply}
          onReplyAll={handleReplyAll}
          onForward={handleForward}
          onPrint={handlePrint}
          onExport={handleExport}
          onPopOut={() => handlePopOut(thread)}
          onToggleContactSidebar={() => toggleSidePanel("contact", sidePanels)}
          onToggleTaskSidebar={() => toggleSidePanel("tasks", sidePanels)}
          onToggleAssistantPanel={assistantUsable ? () => toggleSidePanel("assistant", sidePanels) : undefined}
        />

        {/* Thread subject */}
        <div className="px-6 py-3 border-b border-border-primary">
          <h1 className="text-lg font-semibold text-text-primary flex items-center gap-2">
            <ThreadSubjectText subject={thread.subject} messages={messages} />
            {thread.isMuted && (
              <span className="text-warning shrink-0" title="Silenziata">
                <VolumeX size={16} />
              </span>
            )}
          </h1>
          <div className="text-xs text-text-tertiary mt-1">
            {messages.length} {messages.length !== 1 ? "messaggi" : "messaggio"} in questa conversazione
          </div>
        </div>

        {/* AI Summary */}
        {activeAccountId && (
          <ThreadSummary
            threadId={thread.id}
            accountId={thread.accountId}
            messages={messages}
          />
        )}

        {/* Messages */}
        <div className="flex-1 overflow-y-auto">
          <ErrorBoundary name="MessageList">
            {messages.map((msg, i) => (
              <Fragment key={msg.id}>
              <MessageItem
                ref={(el) => { messageRefs.current[i] = el; }}
                message={msg}
                isLast={i === messages.length - 1}
                focused={i === focusedMsgIdx}
                blockImages={blockImages}
                senderAllowlisted={msg.from_address ? allowlistedSenders.has(msg.from_address) : false}
                isSpam={thread.labelIds.includes("SPAM")}
                onContextMenu={(e) => handleMessageContextMenu(e, msg)}
              />
              {replyOpen && msg.id === answeredMessageId && (
                <ComposerSlot accountId={thread.accountId} threadId={thread.id} />
              )}
              </Fragment>
            ))}
          </ErrorBoundary>

          {/* While the reply is being written the other ways to start one are out of the way. */}
          <div hidden={replyOpen}>
          {/* Smart Reply Suggestions */}
          {activeAccountId && messages.length > 0 && (
            <SmartReplySuggestions
              threadId={thread.id}
              accountId={activeAccountId}
              messages={messages}
              noReply={noReply}
            />
          )}

          {/* Inline Reply */}
          {activeAccountId && (
            <Suspense fallback={null}>
            <InlineReply
              thread={thread}
              messages={messages}
              accountId={activeAccountId}
              noReply={noReply}
              onSent={() => {
                // Reload messages after sending
                getMessagesWithBodies(activeAccountId, thread.id)
                  .then(setMessages)
                  .catch(console.error);
              }}
            />
            </Suspense>
          )}
          </div>
        </div>
      </div>

      {/* Right slot (assistant, contact, tasks) — overlay at narrow widths, inline at wide */}
      {activeAccountId && (
        <ThreadSidePanels
          shown={sidePanels}
          accountId={activeAccountId}
          threadId={thread.id}
          messages={messages}
          contact={primarySender ? { email: primarySender, name: primarySenderName } : null}
          onUseDraft={handleUseAssistantDraft}
        />
      )}

      {/* Raw message source modal */}
      {rawMessageTarget && (
        <RawMessageModal
          isOpen={true}
          onClose={() => setRawMessageTarget(null)}
          messageId={rawMessageTarget.messageId}
          accountId={rawMessageTarget.accountId}
        />
      )}

      {/* AI Task Extraction Dialog */}
      {showTaskExtract && activeAccountId && (
        <AiTaskExtractDialog
          threadId={thread.id}
          accountId={activeAccountId}
          messages={messages}
          onClose={() => setShowTaskExtract(false)}
        />
      )}
    </div>
  );
}
