import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CSSTransition } from "react-transition-group";
import { createDocument } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import { Clock, Maximize2, Minimize2, ExternalLink } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { AddressInput } from "./AddressInput";
import { EditorToolbar } from "./EditorToolbar";
import { AiWriting, aiWritingKey, isAiWritingTransaction } from "./ai/aiWritingExtension";
import { QuotedMessage } from "./ai/quotedMessage";
import { ComposerImage, composedHtml, forgetImagePermission } from "./composerImage";
import { AiWritingOverlay } from "./ai/AiWritingOverlay";
import { AiWritingRow } from "./ai/AiWritingRow";
import { useAiWriting } from "./ai/useAiWriting";
import { liveEditor } from "./liveEditor";
import { ParkedReply } from "./ParkedReply";
import { AttachmentPicker } from "./AttachmentPicker";
import { ScheduleSendDialog } from "./ScheduleSendDialog";
import { SignatureSelector } from "./SignatureSelector";
import { TemplatePicker } from "./TemplatePicker";
import { FromSelector } from "./FromSelector";
import { useComposerStore } from "@/stores/composerStore";
import { dockOf, isWrittenInConversation, useComposerDockStore } from "@/stores/composerDockStore";
import { useAccountStore } from "@/stores/accountStore";
import { useUIStore } from "@/stores/uiStore";
import { archiveThread, deleteDraft as deleteDraftAction } from "@/services/emailActions";
import { buildRawEmail } from "@/utils/emailBuilder";
import { upsertContact } from "@/services/db/contacts";
import { getSetting } from "@/services/db/settings";
import { insertScheduledEmail } from "@/services/db/scheduledEmails";
import { getDefaultSignature } from "@/services/db/signatures";
import { getAliasesForAccount, mapDbAlias, type SendAsAlias } from "@/services/db/sendAsAliases";
import { resolveFromAddress } from "@/utils/resolveFromAddress";
import { startAutoSave, stopAutoSave } from "@/services/composer/draftAutoSave";
import { openComposerWindow } from "@/services/composer/composerWindow";
import { reopenMessage, sendOrReopen, sendWithUndo } from "@/services/composer/undoSend";
import { getTemplatesForAccount, type DbTemplate } from "@/services/db/templates";
import { readFileAsBase64 } from "@/utils/fileUtils";
import { interpolateVariables } from "@/utils/templateVariables";
import { sanitizeHtml } from "@/utils/sanitize";

/**
 * `standalone`: the composer is the whole content of a window of its own,
 * which already has a title bar and its buttons.
 */
export function Composer({ standalone = false }: { standalone?: boolean }) {
  // Individual selectors — only re-render when each specific value changes
  const isOpen = useComposerStore((s) => s.isOpen);
  const mode = useComposerStore((s) => s.mode);
  const threadId = useComposerStore((s) => s.threadId);
  const threadAccountId = useComposerStore((s) => s.threadAccountId);
  const to = useComposerStore((s) => s.to);
  const cc = useComposerStore((s) => s.cc);
  const bcc = useComposerStore((s) => s.bcc);
  const subject = useComposerStore((s) => s.subject);
  const showCcBcc = useComposerStore((s) => s.showCcBcc);
  const fromEmail = useComposerStore((s) => s.fromEmail);
  const viewMode = useComposerStore((s) => s.viewMode);
  const signatureHtml = useComposerStore((s) => s.signatureHtml);
  const isSaving = useComposerStore((s) => s.isSaving);
  const lastSavedAt = useComposerStore((s) => s.lastSavedAt);
  const openCount = useComposerStore((s) => s.openCount);
  // Note: bodyHtml intentionally NOT subscribed — TipTap manages its own editor state.
  // Subscribing would cause full re-renders on every keystroke.
  const closeComposer = useComposerStore((s) => s.closeComposer);
  const setTo = useComposerStore((s) => s.setTo);
  const setCc = useComposerStore((s) => s.setCc);
  const setBcc = useComposerStore((s) => s.setBcc);
  const setSubject = useComposerStore((s) => s.setSubject);
  const setShowCcBcc = useComposerStore((s) => s.setShowCcBcc);
  const setFromEmail = useComposerStore((s) => s.setFromEmail);
  const setViewMode = useComposerStore((s) => s.setViewMode);
  const addAttachment = useComposerStore((s) => s.addAttachment);

  const storeActiveAccountId = useAccountStore((s) => s.activeAccountId);
  const accounts = useAccountStore((s) => s.accounts);
  // Account used to send: starts as the active one (the thread's own account
  // in the unified view) and changes when another account is picked in "Da".
  const [sendAccountId, setSendAccountId] = useState<string | null>(null);
  const activeAccountId = sendAccountId ?? storeActiveAccountId;
  const [allAliases, setAllAliases] = useState<SendAsAlias[]>([]);
  const activeAccount = accounts.find((a) => a.id === activeAccountId);
  const sendingRef = useRef(false);
  /** What a message opened again by "Annulla" had, and opening one would choose anew. */
  const reopenedRef = useRef<{
    openCount: number;
    accountId: string;
    signatureHtml: string;
    signatureId: string | null;
  } | null>(null);
  const [showSchedule, setShowSchedule] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [aliases, setAliases] = useState<SendAsAlias[]>([]);
  const templateShortcutsRef = useRef<DbTemplate[]>([]);
  const dragCounterRef = useRef(0);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
        link: { openOnClick: false },
      }),
      Placeholder.configure({
        placeholder: "Scrivi il tuo messaggio...",
      }),
      ComposerImage.configure({
        inline: true,
        allowBase64: true,
      }),
      QuotedMessage,
      AiWriting,
    ],
    content: useComposerStore.getState().bodyHtml,
    onUpdate: ({ editor: ed, transaction }) => {
      // While a model is writing, the document holds text that is not there
      // to stay: what the user types elsewhere meanwhile is saved with the
      // one update the job announces when it ends.
      if (aiWritingKey.getState(ed.state)?.phase === "working") return;

      useComposerStore.getState().setBodyHtml(composedHtml(ed));

      // Text a model wrote is not the user typing a template shortcut.
      if (isAiWritingTransaction(transaction)) return;

      // Check for template shortcut triggers
      const templates = templateShortcutsRef.current;
      if (templates.length === 0) return;

      const text = ed.state.doc.textContent;
      for (const tmpl of templates) {
        if (!tmpl.shortcut) continue;
        if (text.endsWith(tmpl.shortcut)) {
          // Delete the shortcut text and insert template body with variables resolved
          const { from } = ed.state.selection;
          const deleteFrom = from - tmpl.shortcut.length;
          if (deleteFrom >= 0) {
            const state = useComposerStore.getState();
            const account = useAccountStore.getState().accounts.find(
              (a) => a.id === useAccountStore.getState().activeAccountId,
            );
            interpolateVariables(tmpl.body_html, {
              recipientEmail: state.to[0],
              senderEmail: account?.email,
              senderName: account?.displayName ?? undefined,
              subject: state.subject || undefined,
            }).then((resolved) => {
              ed.chain()
                .deleteRange({ from: deleteFrom, to: from })
                .insertContent(resolved)
                .run();
            });
            if (tmpl.subject && !state.subject) {
              setSubject(tmpl.subject);
            }
          }
          break;
        }
      }
    },
    editorProps: {
      attributes: {
        class:
          "prose prose-sm max-w-none px-4 py-3 min-h-[200px] focus:outline-none text-text-primary",
      },
      handleDrop: (_view, event) => {
        // Prevent TipTap from handling file drops as inline content.
        // Returning true stops TipTap's Image extension from intercepting the drop,
        // allowing the event to bubble up to the composer's onDrop for attachment handling.
        if (event.dataTransfer?.files?.length) {
          return true;
        }
        return false;
      },
    },
  });

  const ownAddresses = useMemo(
    () => [...accounts.map((a) => a.email), ...allAliases.map((a) => a.email)],
    [accounts, allAliases],
  );
  const ai = useAiWriting(editor, {
    mode,
    // The writing style is the one of the account the message is sent from.
    accountId: activeAccountId,
    // The thread's own account, not the one picked in "Da": the
    // conversation is read from where it lives.
    thread:
      threadId && (threadAccountId ?? activeAccountId)
        ? { accountId: (threadAccountId ?? activeAccountId) as string, threadId }
        : null,
    subject,
    to,
    cc,
    writer: { name: activeAccount?.displayName, email: fromEmail ?? activeAccount?.email },
    hasSignature: Boolean(signatureHtml),
    ownAddresses,
  });
  const settleAi = ai.settle;
  const aiRef = useRef(ai);
  aiRef.current = ai;

  // The editor outlives the composer window: every time the composer opens
  // (again, or with another message while it is open) the editor takes the
  // new body, and forgets the history of the message before it.
  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
    aiRef.current.settle();
    aiRef.current.closeRow();
    forgetImagePermission(editor);
    let doc = createDocument(useComposerStore.getState().bodyHtml, editor.schema);
    // The editor keeps an empty line under a message that ends with a quoted
    // message or a list. It is there from the start: added afterwards it
    // would count as a change, and an untouched message would be saved as a draft.
    const paragraph = editor.schema.nodes.paragraph;
    if (paragraph && doc.lastChild && doc.lastChild.type !== paragraph) {
      doc = doc.copy(doc.content.addToEnd(paragraph.create()));
    }
    editor.view.updateState(EditorState.create({ doc, plugins: editor.state.plugins }));
    // Whoever follows the editor's transactions sees the new document.
    editor.view.dispatch(editor.state.tr);
  }, [editor, openCount]);

  // A job still writing when the composer closes is stopped.
  useEffect(() => {
    if (!isOpen) settleAi();
  }, [isOpen, settleAi]);

  // Another message opened over the one on screen starts from its own
  // account, not from the one picked in "Da" for the message before it.
  useEffect(() => {
    const reopened = reopenedRef.current;
    setSendAccountId(reopened?.openCount === openCount ? reopened.accountId : null);
  }, [openCount]);

  // Every account's addresses for the "Da" selector (unified compose)
  useEffect(() => {
    if (!isOpen) {
      setSendAccountId(null);
      return;
    }
    const emailAccounts = accounts.filter((a) => a.provider !== "caldav");
    Promise.all(
      emailAccounts.map(async (acc) => {
        const list = (await getAliasesForAccount(acc.id)).map(mapDbAlias);
        if (list.length > 0) return list;
        return [{
          id: `account-${acc.id}`,
          accountId: acc.id,
          email: acc.email,
          displayName: acc.displayName,
          replyToAddress: null,
          signatureId: null,
          isPrimary: true,
          isDefault: false,
          treatAsAlias: false,
          verificationStatus: "accepted",
        } satisfies SendAsAlias];
      }),
    ).then((lists) => setAllAliases(lists.flat()));
  }, [isOpen, accounts]);

  // Load signature, aliases, and templates in parallel when composer opens,
  // and again for each message opened while it is open: the store starts it
  // without a signature and without a sender.
  useEffect(() => {
    if (!isOpen || !activeAccountId) return;
    let cancelled = false;

    Promise.all([
      getDefaultSignature(activeAccountId),
      getAliasesForAccount(activeAccountId),
      getTemplatesForAccount(activeAccountId),
    ]).then(([sig, dbAliases, templates]) => {
      if (cancelled) return;
      const store = useComposerStore.getState();

      // Signature: switching to an account without one must drop the old one
      const reopened = reopenedRef.current;
      const kept = reopened?.openCount === openCount && reopened.accountId === activeAccountId ? reopened : null;
      store.setSignatureHtml(kept ? kept.signatureHtml : (sig?.body_html ?? ""));
      store.setSignatureId(kept ? kept.signatureId : (sig?.id ?? null));

      // Aliases + fromEmail resolution
      const mapped = dbAliases.map(mapDbAlias);
      setAliases(mapped);
      if (!store.fromEmail && mapped.length > 0) {
        if (store.mode === "reply" || store.mode === "replyAll" || store.mode === "forward") {
          const resolved = resolveFromAddress(mapped, store.to.join(", "), store.cc.join(", "));
          if (resolved) store.setFromEmail(resolved.email);
        } else {
          const defaultAlias = mapped.find((a) => a.isDefault) ?? mapped.find((a) => a.isPrimary) ?? mapped[0];
          if (defaultAlias) store.setFromEmail(defaultAlias.email);
        }
      }

      // Templates
      templateShortcutsRef.current = templates.filter((t) => t.shortcut);
    });

    return () => { cancelled = true; };
  }, [isOpen, activeAccountId, openCount]);

  // Start/stop draft auto-save
  useEffect(() => {
    if (!isOpen || !activeAccountId) return;
    startAutoSave(activeAccountId);
    return () => { stopAutoSave(); };
  }, [isOpen, activeAccountId]);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current++;
    if (e.dataTransfer.types.includes("Files")) {
      setIsDragging(true);
    }
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current--;
    if (dragCounterRef.current === 0) {
      setIsDragging(false);
    }
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
  }, []);

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current = 0;
    setIsDragging(false);

    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;

    for (const file of Array.from(files)) {
      const content = await readFileAsBase64(file);
      addAttachment({
        id: crypto.randomUUID(),
        file,
        filename: file.name,
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        content,
      });
    }
  }, [addAttachment]);

  const getFullHtml = useCallback(() => {
    // Text a model is still writing is never sent: the original goes back first.
    settleAi();
    // Without a usable editor the body is the last one it reported.
    const live = liveEditor(editor);
    const editorHtml = live ? composedHtml(live) : useComposerStore.getState().bodyHtml;
    if (!signatureHtml) return editorHtml;
    return `${editorHtml}<div style="margin-top:16px;border-top:1px solid #e5e5e5;padding-top:12px">${sanitizeHtml(signatureHtml)}</div>`;
  }, [editor, signatureHtml, settleAi]);

  const handleSend = useCallback(async () => {
    if (!activeAccountId || !activeAccount || sendingRef.current) return;
    // Not while a model is writing: what would leave is the text from before, or none.
    if (aiRef.current.busy) return;
    const state = useComposerStore.getState();
    if (state.to.length === 0) return;

    sendingRef.current = true;
    stopAutoSave();

    const html = getFullHtml();
    const live = liveEditor(editor);
    const bodyHtml = live ? composedHtml(live) : useComposerStore.getState().bodyHtml;
    const senderEmail = state.fromEmail ?? activeAccount.email;
    const raw = buildRawEmail({
      from: senderEmail,
      to: state.to,
      cc: state.cc.length > 0 ? state.cc : undefined,
      bcc: state.bcc.length > 0 ? state.bcc : undefined,
      subject: state.subject,
      htmlBody: html,
      inReplyTo: state.inReplyToMessageId ?? undefined,
      threadId: state.threadId ?? undefined,
      attachments: state.attachments.length > 0
        ? state.attachments.map((a) => ({
            filename: a.filename,
            mimeType: a.mimeType,
            content: a.content,
          }))
        : undefined,
    });

    // Get undo send delay
    const delaySetting = await getSetting("undo_send_delay_seconds");
    const delay = parseInt(delaySetting ?? "5", 10) * 1000;
    const currentDraftId = state.draftId;

    const reopen = () => {
      const before = useComposerStore.getState().openCount;
      const otherAccount = activeAccountId !== useAccountStore.getState().activeAccountId;
      reopenMessage(
        {
          mode: state.mode,
          to: state.to,
          cc: state.cc,
          bcc: state.bcc,
          subject: state.subject,
          bodyHtml,
          threadId: state.threadId,
          threadAccountId: state.threadAccountId,
          inReplyToMessageId: state.inReplyToMessageId,
          draftId: currentDraftId,
          fromEmail: state.fromEmail,
          attachments: state.attachments,
          viewMode: state.viewMode,
        },
        otherAccount,
      );
      const after = useComposerStore.getState().openCount;
      if (after === before) return;
      reopenedRef.current = {
        openCount: after,
        accountId: activeAccountId,
        signatureHtml: state.signatureHtml,
        signatureId: state.signatureId,
      };
    };

    sendWithUndo(delay, async () => {
      try {
        if (!(await sendOrReopen(activeAccountId, raw, state.threadId ?? undefined, reopen))) return;

        // Delete draft if it was saved
        if (currentDraftId) {
          try { await deleteDraftAction(activeAccountId, currentDraftId); } catch { /* ignore */ }
        }

        // Send & archive: remove from inbox if replying to a thread
        if (useUIStore.getState().sendAndArchive && state.threadId) {
          try { await archiveThread(activeAccountId, state.threadId, []); } catch { /* ignore */ }
        }

        // Update contacts frequency
        for (const addr of [...state.to, ...state.cc, ...state.bcc]) {
          await upsertContact(addr, null);
        }
      } catch (err) {
        console.error("Failed to send email:", err);
      }
    }, reopen);
    closeComposer();
    // The message is on its way: the next one can be sent, also after "Annulla".
    sendingRef.current = false;
  }, [activeAccountId, activeAccount, closeComposer, editor, getFullHtml]);

  const handleSchedule = useCallback(async (scheduledAt: number) => {
    if (!activeAccountId || !activeAccount) return;
    if (aiRef.current.busy) return;
    const state = useComposerStore.getState();
    if (state.to.length === 0) return;

    const html = getFullHtml();

    const attachmentData = state.attachments.length > 0
      ? JSON.stringify(state.attachments.map((a) => ({
          filename: a.filename,
          mimeType: a.mimeType,
          content: a.content,
        })))
      : null;

    await insertScheduledEmail({
      accountId: activeAccountId,
      toAddresses: state.to.join(", "),
      ccAddresses: state.cc.length > 0 ? state.cc.join(", ") : null,
      bccAddresses: state.bcc.length > 0 ? state.bcc.join(", ") : null,
      subject: state.subject,
      bodyHtml: html,
      replyToMessageId: state.inReplyToMessageId,
      threadId: state.threadId,
      scheduledAt,
      signatureId: null,
    });

    // Store attachment data if present
    if (attachmentData) {
      // The insertScheduledEmail doesn't have an attachmentPaths param,
      // so we update it separately via the existing column
      const { getDb } = await import("@/services/db/connection");
      const db = await getDb();
      // Get the most recently inserted scheduled email for this account
      const rows = await db.select<{ id: string }[]>(
        "SELECT id FROM scheduled_emails WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1",
        [activeAccountId],
      );
      if (rows[0]) {
        await db.execute(
          "UPDATE scheduled_emails SET attachment_paths = $1 WHERE id = $2",
          [attachmentData, rows[0].id],
        );
      }
    }

    stopAutoSave();
    // Delete the draft if exists
    if (state.draftId) {
      try {
        await deleteDraftAction(activeAccountId, state.draftId);
      } catch { /* ignore */ }
    }

    setShowSchedule(false);
    closeComposer();
  }, [activeAccountId, activeAccount, closeComposer, getFullHtml]);

  const handleDiscard = useCallback(async () => {
    stopAutoSave();
    // Delete the draft if it was saved
    const currentDraftId = useComposerStore.getState().draftId;
    if (currentDraftId && activeAccountId) {
      try {
        await deleteDraftAction(activeAccountId, currentDraftId);
      } catch { /* ignore */ }
    }
    closeComposer();
  }, [activeAccountId, closeComposer]);

  const handlePopOutComposer = useCallback(async () => {
    try {
      settleAi();
      const live = liveEditor(editor);
      const state = useComposerStore.getState();
      await openComposerWindow({ ...state, bodyHtml: live ? composedHtml(live) : state.bodyHtml });

      stopAutoSave();
      closeComposer();
    } catch (err) {
      console.error("Failed to pop out composer:", err);
    }
  }, [editor, closeComposer, settleAi]);

  const isFullpage = viewMode === "fullpage";

  // A reply is written inside its conversation, after the message it answers;
  // with that conversation not on screen it waits for it to be opened again.
  const dock = useComposerDockStore((s) => s.dock);
  const inConversation = useComposerStore(isWrittenInConversation) && !standalone;
  const dockElement = useComposerStore((s) => (inConversation ? dockOf(s, dock) : null))?.element ?? null;

  // The reply has just been opened, or found its place again: the cursor is
  // in it, and part of the message being answered stays in sight above.
  const panelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!dockElement) return;
    const timer = setTimeout(() => {
      panelRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      if (useComposerStore.getState().to.length > 0) {
        liveEditor(editor)?.commands.focus("start", { scrollIntoView: false });
      }
    }, 50);
    return () => clearTimeout(timer);
  }, [dockElement, openCount, editor]);

  const modeLabel =
    mode === "reply"
      ? "Rispondi"
      : mode === "replyAll"
        ? "Rispondi a tutti"
        : mode === "forward"
          ? "Inoltra"
          : "Nuovo messaggio";

  const savedLabel = isSaving
    ? "Salvataggio..."
    : lastSavedAt
      ? "Bozza salvata"
      : null;

  const panel = (
    <div
      ref={panelRef}
      role="group"
      aria-label={modeLabel}
      className={`relative bg-bg-primary flex flex-col ${
        standalone
          ? `flex-1 min-h-0 ${isDragging ? "border-2 border-accent" : ""}`
          : `border rounded-lg ${isDragging ? "border-accent border-2" : "border-border-primary"} ${
              dockElement
                ? "mx-4 my-3 scroll-mt-28"
                : `glass-modal pointer-events-auto slide-up-panel ${
                    isFullpage ? "w-full h-full max-w-5xl" : "w-full max-w-2xl max-h-[80vh]"
                  }`
            }`
      }`}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {isDragging && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-accent/10 rounded-lg pointer-events-none">
          <span className="text-sm font-medium text-accent">Trascina qui i file da allegare</span>
        </div>
      )}

      {/* Header */}
      {!standalone && (
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-border-primary bg-bg-secondary rounded-t-lg">
        <span className="text-sm font-medium text-text-primary">
          {modeLabel}
        </span>
        <div className="flex items-center gap-1">
          <button
            onClick={() => setViewMode(isFullpage ? "modal" : "fullpage")}
            className="text-text-tertiary hover:text-text-primary p-1 rounded transition-colors"
            title={isFullpage ? "Riduci" : "Espandi"}
          >
            {isFullpage ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button
            onClick={handlePopOutComposer}
            className="text-text-tertiary hover:text-text-primary p-1 rounded transition-colors"
            title="Apri in una nuova finestra"
          >
            <ExternalLink size={14} />
          </button>
          <button
            onClick={closeComposer}
            className="text-text-tertiary hover:text-text-primary text-lg leading-none p-1"
            title="Chiudi il messaggio"
            aria-label="Chiudi il messaggio"
          >
            ×
          </button>
        </div>
      </div>
      )}

      {/* Address fields */}
      <div className="px-3 py-2 space-y-1.5 border-b border-border-secondary">
        <FromSelector
          aliases={allAliases.length > 0 ? allAliases : aliases}
          selectedEmail={fromEmail ?? activeAccount?.email ?? ""}
          selectedAccountId={activeAccountId}
          onChange={(alias) => {
            if (alias.accountId !== activeAccountId) setSendAccountId(alias.accountId);
            setFromEmail(alias.email);
          }}
        />
        <AddressInput label="A" addresses={to} onChange={setTo} />
        {showCcBcc ? (
          <>
            <AddressInput label="Cc" addresses={cc} onChange={setCc} />
            <AddressInput label="Ccn" addresses={bcc} onChange={setBcc} />
          </>
        ) : (
          <button
            onClick={() => setShowCcBcc(true)}
            className="text-xs text-accent hover:text-accent-hover ml-16"
          >
            Cc / Ccn
          </button>
        )}
      </div>

      {/* Subject */}
      <div className="px-3 py-1.5 border-b border-border-secondary">
        <div className="flex items-center gap-2">
          <span className="text-xs text-text-tertiary w-14 shrink-0">
            Oggetto
          </span>
          <input
            type="text"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="Oggetto"
            className="flex-1 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-tertiary"
          />
        </div>
      </div>

      {/* Editor toolbar */}
      {/* In a conversation the text scrolls with the messages: toolbar and "Invia" stay in sight. */}
      <div className={dockElement ? "sticky top-0 z-10 bg-bg-primary" : undefined}>
        <EditorToolbar
          editor={editor}
          onToggleAiAssist={ai.available ? ai.toggleRow : undefined}
          aiAssistOpen={ai.rowOpen}
        />
      </div>

      {/* Writing with AI: the offer to translate the reply, and the AI row */}
      <AiWritingRow ai={ai} editor={editor} />

      {/* Editor */}
      <div className={dockElement ? undefined : "flex-1 overflow-y-auto"}>
        <div className="relative">
          <EditorContent editor={editor} />
          <AiWritingOverlay ai={ai} editor={editor} />
        </div>
        {signatureHtml && (
          <div
            className="px-4 py-2 border-t border-border-secondary text-xs text-text-tertiary"
            dangerouslySetInnerHTML={{ __html: sanitizeHtml(signatureHtml) }}
          />
        )}
      </div>

      {/* Attachments */}
      <div className="border-t border-border-secondary">
        <AttachmentPicker />
      </div>

      {/* Footer */}
      <div
        className={`flex items-center justify-between flex-wrap gap-2 px-4 py-2.5 border-t border-border-primary bg-bg-secondary ${
          standalone ? "" : "rounded-b-lg"
        } ${dockElement ? "sticky bottom-0 z-10" : ""}`}
      >
        <div className="flex items-center gap-3 min-w-0 flex-wrap">
          <div className="text-xs text-text-tertiary">
            {fromEmail ?? activeAccount?.email ?? "Nessun account"}
          </div>
          {savedLabel && (
            <span className={`text-xs text-text-tertiary italic transition-opacity duration-200 ${isSaving ? "animate-pulse" : ""}`}>
              {savedLabel}
            </span>
          )}
          <SignatureSelector />
          <TemplatePicker editor={editor} />
        </div>
        <div className="flex items-center gap-2 ml-auto">
          <Button
            variant="secondary"
            onClick={handleDiscard}
          >
            Elimina
          </Button>
          <div className="flex items-center">
            <button
              onClick={handleSend}
              disabled={to.length === 0 || ai.busy}
              className="px-4 py-1.5 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-l-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Invia
            </button>
            <button
              onClick={() => setShowSchedule(true)}
              disabled={to.length === 0 || ai.busy}
              className="px-2 py-1.5 text-white bg-accent hover:bg-accent-hover border-l border-white/20 rounded-r-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              title="Programma invio"
            >
              <Clock size={12} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  const schedule = showSchedule && (
    <ScheduleSendDialog
      onSchedule={handleSchedule}
      onClose={() => setShowSchedule(false)}
    />
  );

  if (standalone) {
    return isOpen ? (
      <>
        {panel}
        {schedule}
      </>
    ) : null;
  }

  if (inConversation) {
    return (
      <>
        {dockElement ? createPortal(panel, dockElement) : <ParkedReply onOpenWindow={handlePopOutComposer} />}
        {dockElement && schedule}
      </>
    );
  }

  return (
    <CSSTransition nodeRef={overlayRef} in={isOpen} timeout={200} classNames="slide-up" unmountOnExit>
    <div ref={overlayRef} className={`fixed inset-0 z-50 flex ${isFullpage ? "items-stretch justify-center p-4" : "items-end justify-center pb-4"} pointer-events-none`}>
      {/* Backdrop */}
      <div
        className="absolute inset-0 pointer-events-auto backdrop-animate"
        onClick={closeComposer}
      />

      {/* Composer window */}
      {panel}

      {schedule}
    </div>
    </CSSTransition>
  );
}
