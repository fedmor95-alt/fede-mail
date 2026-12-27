import { useState, useCallback, useEffect, useRef } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import { Reply, ReplyAll, Forward, Send, Maximize2, RotateCcw, Sparkles, X, Loader2 } from "lucide-react";
import { useAccountStore } from "@/stores/accountStore";
import { useComposerStore } from "@/stores/composerStore";
import { isReplyParked, isReplyTo } from "@/stores/composerDockStore";
import { useUIStore } from "@/stores/uiStore";
import { reopenMessage, sendOrReopen, sendWithUndo } from "@/services/composer/undoSend";
import { archiveThread } from "@/services/emailActions";
import { buildRawEmail } from "@/utils/emailBuilder";
import { upsertContact } from "@/services/db/contacts";
import { getSetting } from "@/services/db/settings";
import { getDefaultSignature } from "@/services/db/signatures";
import { sanitizeHtml } from "@/utils/sanitize";
import {
  isAutoDraftEnabled,
  generateAutoDraft,
  regenerateAutoDraft,
  type AutoDraftMode,
} from "@/services/ai/writingStyleService";
import { aiErrorMessage, AiError, isFixedInAiSettings } from "@/services/ai/errors";
import { AiMark } from "@/components/ui/AiMark";
import { AiSettingsLink, type ShownAiError } from "@/components/ui/AiSettingsLink";
import { useOwnAddresses } from "@/hooks/useOwnAddresses";
import { AI_WRITING_SHORTCUT_LABEL, AiWriting } from "@/components/composer/ai/aiWritingExtension";
import { AiWritingOverlay } from "@/components/composer/ai/AiWritingOverlay";
import { AiWritingRow } from "@/components/composer/ai/AiWritingRow";
import { useAiWriting } from "@/components/composer/ai/useAiWriting";
import { liveEditor } from "@/components/composer/liveEditor";
import { formatShortcut } from "@/constants/shortcuts";
import type { DbMessage } from "@/services/db/messages";
import type { Thread } from "@/stores/threadStore";

type ReplyMode = "reply" | "replyAll" | "forward";

interface InlineReplyProps {
  thread: Thread;
  messages: DbMessage[];
  accountId: string;
  noReply?: boolean;
  onSent: () => void;
}

export function InlineReply({ thread, messages, accountId, noReply, onSent }: InlineReplyProps) {
  const [mode, setMode] = useState<ReplyMode | null>(null);
  const [sending, setSending] = useState(false);
  const [signatureHtml, setSignatureHtml] = useState("");
  const [autoDraftLoading, setAutoDraftLoading] = useState(false);
  const [hasAutoDraft, setHasAutoDraft] = useState(false);
  /** Why "Rigenera" did not give a new draft. */
  const [draftError, setDraftError] = useState<ShownAiError | null>(null);
  const accounts = useAccountStore((s) => s.accounts);
  const activeAccount = accounts.find((a) => a.id === accountId);
  const openComposer = useComposerStore((s) => s.openComposer);
  const containerRef = useRef<HTMLDivElement>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoDraftAbortRef = useRef(false);
  const autoDraftRequestRef = useRef<AbortController | null>(null);

  /** Stops a draft that is still being written (the model is not left working for nothing). */
  const cancelAutoDraft = useCallback(() => {
    autoDraftAbortRef.current = true;
    autoDraftRequestRef.current?.abort();
    autoDraftRequestRef.current = null;
  }, []);

  const lastMessage = messages[messages.length - 1];

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ heading: false, link: { openOnClick: false } }),
      Placeholder.configure({
        placeholder: "Scrivi la tua risposta...",
      }),
      AiWriting,
    ],
    content: "",
    editorProps: {
      attributes: {
        class: "prose prose-sm max-w-none px-3 py-2 min-h-[80px] max-h-[200px] overflow-y-auto focus:outline-none text-text-primary text-sm",
      },
    },
  });
  // Read by what runs later than the render it was started in (a timer, the
  // answer of a model): the editor of that render may have been replaced.
  const editorRef = useRef(editor);
  editorRef.current = editor;

  const { addresses: ownAddresses } = useOwnAddresses();
  const ai = useAiWriting(editor, {
    // While the automatic draft is being prepared the editor is its own.
    enabled: !autoDraftLoading,
    mode: mode ?? "reply",
    accountId,
    thread: { accountId: lastMessage?.account_id ?? accountId, threadId: thread.id },
    messages,
    subject: lastMessage?.subject ?? undefined,
    writer: { name: activeAccount?.displayName, email: activeAccount?.email },
    hasSignature: Boolean(signatureHtml),
    ownAddresses,
  });
  const settleAi = ai.settle;
  const closeAiRow = ai.closeRow;
  // Read by the handlers below at the moment a key is pressed.
  const aiBusyRef = useRef(ai.busy);
  aiBusyRef.current = ai.busy;
  const aiPhaseRef = useRef(ai.state.phase);
  aiPhaseRef.current = ai.state.phase;

  // The reply box closed (sent, expanded, cancelled): nothing of the AI's stays behind.
  useEffect(() => {
    if (mode !== null) return;
    settleAi();
    closeAiRow();
  }, [mode, settleAi, closeAiRow]);

  const loadAutoDraft = useCallback(async (draftMode: AutoDraftMode) => {
    if (!liveEditor(editorRef.current)) return;
    autoDraftAbortRef.current = false;
    const controller = new AbortController();
    autoDraftRequestRef.current = controller;
    setAutoDraftLoading(true);
    try {
      const enabled = await isAutoDraftEnabled();
      if (!enabled || controller.signal.aborted) return;

      const draft = await generateAutoDraft(thread.id, accountId, messages, draftMode, { signal: controller.signal });
      if (controller.signal.aborted || !draft) return;

      // Only set content if the editor is still empty (user hasn't typed)
      const target = liveEditor(editorRef.current);
      if (target?.isEmpty) {
        target.commands.setContent(draft);
        setHasAutoDraft(true);
      }
    } catch {
      // A draft nobody asked for: when it cannot be prepared the reply box simply stays empty.
    } finally {
      if (autoDraftRequestRef.current === controller) {
        autoDraftRequestRef.current = null;
        setAutoDraftLoading(false);
      }
    }
  }, [thread.id, accountId, messages]);

  const activateMode = useCallback((newMode: ReplyMode) => {
    setMode(newMode);
    setHasAutoDraft(false);
    setDraftError(null);
    cancelAutoDraft(); // Cancel any in-flight draft
    if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
    focusTimerRef.current = setTimeout(() => liveEditor(editorRef.current)?.commands.focus(), 50);

    // Trigger auto-draft for reply/replyAll (not forward)
    if (newMode === "reply" || newMode === "replyAll") {
      loadAutoDraft(newMode);
    }
  }, [loadAutoDraft, cancelAutoDraft]);

  // Load default signature
  useEffect(() => {
    getDefaultSignature(accountId).then((sig) => {
      setSignatureHtml(sig?.body_html ?? "");
    });
  }, [accountId]);

  // Listen for inline reply events from keyboard shortcuts
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as { mode: ReplyMode } | undefined;
      // With the full reply open in this conversation, this box is out of sight.
      if (detail?.mode && !isReplyTo(useComposerStore.getState(), accountId, thread.id)) {
        activateMode(detail.mode);
      }
    };
    window.addEventListener("velo-inline-reply", handler);
    return () => window.removeEventListener("velo-inline-reply", handler);
  }, [activateMode, accountId, thread.id]);

  // Scroll into view when activated
  useEffect(() => {
    if (mode && containerRef.current) {
      containerRef.current.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [mode]);

  const getRecipients = useCallback((): { to: string[]; cc: string[] } => {
    if (!lastMessage) return { to: [], cc: [] };

    if (mode === "forward") return { to: [], cc: [] };

    const replyTo = lastMessage.reply_to ?? lastMessage.from_address;

    if (mode === "reply") {
      return { to: replyTo ? [replyTo] : [], cc: [] };
    }

    // replyAll
    const allTo = new Set<string>();
    if (replyTo) allTo.add(replyTo);
    if (lastMessage.to_addresses) {
      lastMessage.to_addresses.split(",").forEach((a) => allTo.add(a.trim()));
    }
    // Remove self from recipients
    if (activeAccount?.email) allTo.delete(activeAccount.email);

    const ccList: string[] = [];
    if (lastMessage.cc_addresses) {
      lastMessage.cc_addresses.split(",").forEach((a) => {
        const trimmed = a.trim();
        if (trimmed && trimmed !== activeAccount?.email) ccList.push(trimmed);
      });
    }

    return { to: Array.from(allTo), cc: ccList };
  }, [lastMessage, mode, activeAccount?.email]);

  const getSubject = useCallback((): string => {
    const sub = lastMessage?.subject ?? "";
    if (mode === "forward") return sub.startsWith("Fwd:") ? sub : `Fwd: ${sub}`;
    return sub.startsWith("Re:") ? sub : `Re: ${sub}`;
  }, [lastMessage, mode]);

  const handleSend = useCallback(async () => {
    const editor = liveEditor(editorRef.current);
    if (!activeAccount || !editor || sending) return;
    // Not while a model is writing: what would leave is the text from before
    // the job, and for a reply being drafted that is an empty message.
    if (aiBusyRef.current) return;
    const { to, cc } = getRecipients();
    if (to.length === 0 && mode !== "forward") return;

    setSending(true);
    try {
      // Text waiting for "Tieni" counts as kept.
      settleAi();
      const written = editor.getHTML();
      let html = written;
      if (signatureHtml) {
        html += `<div style="margin-top:16px;border-top:1px solid #e5e5e5;padding-top:12px">${sanitizeHtml(signatureHtml)}</div>`;
      }

      const raw = buildRawEmail({
        from: activeAccount.email,
        to,
        cc: cc.length > 0 ? cc : undefined,
        subject: getSubject(),
        htmlBody: html,
        inReplyTo: lastMessage?.id,
        threadId: thread.id,
      });

      // Get undo send delay
      const delaySetting = await getSetting("undo_send_delay_seconds");
      const delay = parseInt(delaySetting ?? "5", 10) * 1000;

      // Stopped, it opens in the full reply: this box may belong to another conversation by then.
      const reopen = () =>
        reopenMessage({
          mode: mode ?? "reply",
          to,
          cc,
          bcc: [],
          subject: getSubject(),
          bodyHtml: written,
          threadId: thread.id,
          threadAccountId: accountId,
          inReplyToMessageId: lastMessage?.id ?? null,
          draftId: null,
          fromEmail: null,
        });

      sendWithUndo(delay, async () => {
        try {
          if (!(await sendOrReopen(accountId, raw, thread.id, reopen))) return;

          // Send & archive: remove from inbox if enabled
          if (useUIStore.getState().sendAndArchive) {
            try { await archiveThread(accountId, thread.id, []); } catch { /* ignore */ }
          }

          // Update contacts frequency
          for (const addr of [...to, ...cc]) {
            await upsertContact(addr, null);
          }
        } catch (err) {
          console.error("Failed to send inline reply:", err);
        }
      }, reopen);

      // Reset state (the conversation may have been left while the setting was read)
      liveEditor(editorRef.current)?.commands.setContent("");
      setMode(null);
      onSent();
    } catch (err) {
      console.error("Failed to send:", err);
    } finally {
      setSending(false);
    }
  }, [activeAccount, sending, getRecipients, getSubject, signatureHtml, lastMessage, thread.id, accountId, mode, onSent, settleAi]);

  const handleExpandToComposer = useCallback(() => {
    const editor = liveEditor(editorRef.current);
    if (!editor || !lastMessage) return;
    const { to, cc } = getRecipients();
    settleAi();
    const bodyHtml = editor.getHTML();

    openComposer({
      mode: mode === "forward" ? "forward" : mode === "replyAll" ? "replyAll" : "reply",
      to,
      cc,
      subject: getSubject(),
      bodyHtml,
      threadId: thread.id,
      threadAccountId: lastMessage.account_id,
      inReplyToMessageId: lastMessage.id,
    });

    // Reset inline state
    editor.commands.setContent("");
    setMode(null);
  }, [lastMessage, getRecipients, getSubject, mode, thread.id, openComposer, settleAi]);

  const handleRegenerateDraft = useCallback(async () => {
    if (!liveEditor(editorRef.current) || !mode || mode === "forward") return;
    cancelAutoDraft();
    autoDraftAbortRef.current = false;
    const controller = new AbortController();
    autoDraftRequestRef.current = controller;
    setAutoDraftLoading(true);
    setDraftError(null);
    try {
      const draft = await regenerateAutoDraft(thread.id, accountId, messages, mode, { signal: controller.signal });
      const target = liveEditor(editorRef.current);
      if (controller.signal.aborted || !draft || !target) return;
      target.commands.setContent(draft);
      setHasAutoDraft(true);
    } catch (err) {
      // The draft already in the editor stays as it is.
      if (controller.signal.aborted || (err instanceof AiError && err.code === "ABORTED")) return;
      setDraftError({ text: aiErrorMessage(err), inSettings: isFixedInAiSettings(err) });
    } finally {
      if (autoDraftRequestRef.current === controller) {
        autoDraftRequestRef.current = null;
        setAutoDraftLoading(false);
      }
    }
  }, [mode, thread.id, accountId, messages, cancelAutoDraft]);

  const handleClearDraft = useCallback(() => {
    const editor = liveEditor(editorRef.current);
    if (!editor) return;
    settleAi();
    editor.commands.setContent("");
    setHasAutoDraft(false);
    setDraftError(null);
    editor.commands.focus();
  }, [settleAi]);

  /** The user would rather write than wait for the draft. */
  const handleWriteMyself = useCallback(() => {
    cancelAutoDraft();
    setAutoDraftLoading(false);
    liveEditor(editorRef.current)?.commands.focus();
  }, [cancelAutoDraft]);

  // Abort auto-draft on user typing
  useEffect(() => {
    if (!editor) return;
    const onUpdate = () => {
      if (autoDraftLoading && !autoDraftAbortRef.current) {
        cancelAutoDraft();
        setAutoDraftLoading(false);
      }
    };
    editor.on("update", onUpdate);
    return () => { editor.off("update", onUpdate); };
  }, [editor, autoDraftLoading, cancelAutoDraft]);

  // Cleanup focus timer on unmount
  useEffect(() => {
    return () => {
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
      cancelAutoDraft();
    };
  }, [cancelAutoDraft]);

  // Handle Ctrl+Enter to send, Escape to close
  useEffect(() => {
    if (!mode) return;
    const handler = (e: KeyboardEvent) => {
      const isSend = e.key === "Enter" && (e.ctrlKey || e.metaKey);
      const isClose = e.key === "Escape";
      if (!isSend && !isClose) return;
      // The listener is on the window, so it hears every key of the app.
      // Only two kinds are the reply box's: a key pressed inside it, and one
      // pressed with the focus nowhere. A key pressed in another field (the
      // assistant's question, the search bar, a dialog) is that field's, and
      // with the composer open over the conversation every key is its own:
      // Ctrl+Enter there must not send this reply, Escape must not empty it.
      const target = e.target instanceof Element ? e.target : null;
      const nowhere = !target || target === document.body || target === document.documentElement;
      const inBox = target !== null && containerRef.current !== null && containerRef.current.contains(target);
      // A reply left in another conversation is not on screen and hears no key.
      const composer = useComposerStore.getState();
      const composerHere = composer.isOpen && (!isReplyParked() || isReplyTo(composer, accountId, thread.id));
      if (composerHere || !(nowhere || inBox)) return;

      if (isSend) {
        e.preventDefault();
        // In the AI's own fields ("Cosa vuoi dire?") the keys belong to the
        // AI, and while its text is arriving there is nothing to send yet.
        if (aiBusyRef.current || target?.closest("[data-ai-writing-ui]")) return;
        handleSend();
        return;
      }
      // With the AI's bar under the text, Escape is the bar's (see
      // useAiWriting): it never empties the reply with that text in it.
      // An Escape something else already took (a menu it closed) is not ours.
      if (aiPhaseRef.current !== "idle" || e.defaultPrevented) return;
      e.preventDefault();
      liveEditor(editorRef.current)?.commands.setContent("");
      setMode(null);
      setHasAutoDraft(false);
      cancelAutoDraft();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [mode, handleSend, cancelAutoDraft, accountId, thread.id]);

  if (!lastMessage) return null;

  // Collapsed state — show reply buttons
  if (!mode) {
    return (
      <div ref={containerRef} className="mx-4 my-3 flex items-center gap-2">
        <button
          onClick={() => activateMode("reply")}
          disabled={noReply}
          title={noReply ? "Questo mittente non accetta risposte" : undefined}
          className="flex items-center gap-1.5 px-4 py-2 text-xs text-text-secondary border border-border-primary rounded-lg hover:bg-bg-hover hover:text-text-primary transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-text-secondary"
        >
          <Reply size={14} />
          Rispondi
        </button>
        <button
          onClick={() => activateMode("replyAll")}
          disabled={noReply}
          title={noReply ? "Questo mittente non accetta risposte" : undefined}
          className="flex items-center gap-1.5 px-4 py-2 text-xs text-text-secondary border border-border-primary rounded-lg hover:bg-bg-hover hover:text-text-primary transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-text-secondary"
        >
          <ReplyAll size={14} />
          Rispondi a tutti
        </button>
        <button
          onClick={() => activateMode("forward")}
          className="flex items-center gap-1.5 px-4 py-2 text-xs text-text-secondary border border-border-primary rounded-lg hover:bg-bg-hover hover:text-text-primary transition-colors"
        >
          <Forward size={14} />
          Inoltra
        </button>
      </div>
    );
  }

  // Expanded state — editor visible
  const { to } = getRecipients();
  const modeLabel = mode === "forward" ? "Inoltra" : "Invia";

  return (
    <div ref={containerRef} className="mx-4 my-3 border border-border-primary rounded-lg overflow-hidden bg-bg-primary">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 bg-bg-secondary border-b border-border-secondary">
        <div className="flex items-center gap-x-2 gap-y-1 flex-wrap min-w-0">
          <div className="flex items-center gap-1 flex-wrap">
            {(["reply", "replyAll", "forward"] as const).map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={`px-2 py-1 text-[0.6875rem] rounded transition-colors ${
                  mode === m
                    ? "bg-accent/10 text-accent font-medium"
                    : "text-text-tertiary hover:text-text-primary"
                }`}
              >
                {m === "reply" ? "Rispondi" : m === "replyAll" ? "Rispondi a tutti" : "Inoltra"}
              </button>
            ))}
          </div>
          {to.length > 0 && (
            <span className="text-[0.6875rem] text-text-tertiary truncate min-w-0 max-w-[200px]">
              a {to.join(", ")}
            </span>
          )}
        </div>
        <button
          onClick={() => setMode(null)}
          className="shrink-0 text-xs text-text-tertiary hover:text-text-primary transition-colors"
        >
          Annulla
        </button>
      </div>

      {/* Writing with AI: the offer to translate the reply, and the AI row */}
      <AiWritingRow ai={ai} editor={editor} />

      {/* The draft being prepared: the editor stays in sight, and typing in it stops the draft. */}
      {autoDraftLoading && (
        <div className="flex items-center gap-2 px-3 py-1.5 text-xs text-text-secondary border-b border-border-secondary">
          <span role="status" className="flex items-center gap-2">
            <Loader2 size={12} className="animate-spin" />
            Preparo una bozza…
          </span>
          <button type="button" onClick={handleWriteMyself} className="text-accent hover:underline">
            Scrivo io
          </button>
        </div>
      )}
      {draftError && (
        <p role="alert" className="px-3 py-1.5 text-xs text-text-secondary border-b border-border-secondary">
          Bozza non rigenerata. {draftError.text}
          {draftError.inSettings && (
            <>
              {" "}
              <AiSettingsLink />
            </>
          )}
        </p>
      )}

      {/* Editor */}
      <div className="relative">
        <EditorContent editor={editor} />
        <AiWritingOverlay ai={ai} editor={editor} />
      </div>

      {/* Footer */}
      {/* It wraps: with a side panel open the pane is narrow, and "Invia" must stay in sight. */}
      <div className="flex items-center justify-between flex-wrap gap-x-2 gap-y-1.5 px-3 py-2 border-t border-border-secondary bg-bg-secondary">
        <div className="flex items-center gap-1 flex-wrap min-w-0">
          <button
            onClick={handleExpandToComposer}
            title="Espandi nel compositore completo"
            className="flex items-center gap-1.5 px-2 py-1 text-xs text-text-tertiary hover:text-text-primary transition-colors"
          >
            <Maximize2 size={12} />
            Espandi
          </button>
          {ai.available && (
            <button
              onClick={ai.toggleRow}
              title={`Scrivi con l'AI (${formatShortcut(AI_WRITING_SHORTCUT_LABEL)})`}
              aria-label="Scrivi con l'AI"
              aria-pressed={ai.rowOpen}
              className={`flex items-center gap-1 px-2 py-1 text-xs transition-colors ${
                ai.rowOpen ? "text-accent" : "text-text-tertiary hover:text-accent"
              }`}
            >
              <Sparkles size={11} />
              AI
            </button>
          )}
          {hasAutoDraft && mode !== "forward" && (
            <>
              <AiMark className="ml-1" label="Bozza scritta dall'AI" />
              <button
                onClick={handleRegenerateDraft}
                disabled={autoDraftLoading}
                title="Rigenera la bozza"
                className="flex items-center gap-1 px-2 py-1 text-xs text-text-tertiary hover:text-accent transition-colors disabled:opacity-50"
              >
                <RotateCcw size={11} />
                Rigenera
              </button>
              <button
                onClick={handleClearDraft}
                title="Elimina la bozza"
                className="flex items-center gap-1 px-2 py-1 text-xs text-text-tertiary hover:text-danger transition-colors"
              >
                <X size={11} />
                Elimina
              </button>
            </>
          )}
        </div>
        <button
          onClick={handleSend}
          disabled={sending || ai.busy || (to.length === 0 && mode !== "forward")}
          className="ml-auto shrink-0 flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Send size={12} />
          {modeLabel}
        </button>
      </div>
    </div>
  );
}
