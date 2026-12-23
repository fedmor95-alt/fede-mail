import { useState, useCallback, useRef, useEffect } from "react";
import { RefreshCw } from "lucide-react";
import { isAiAvailable } from "@/services/ai/router";
import { generateSmartReplies } from "@/services/ai/aiService";
import { aiErrorMessage, AiError } from "@/services/ai/errors";
import { deleteAiResult, threadFingerprint } from "@/services/db/aiResults";
import { useComposerStore } from "@/stores/composerStore";
import { escapeHtml } from "@/utils/sanitize";
import { AiMark } from "@/components/ui/AiMark";
import type { DbMessage } from "@/services/db/messages";

interface SmartReplySuggestionsProps {
  threadId: string;
  accountId: string;
  messages: DbMessage[];
  noReply?: boolean;
}

export function SmartReplySuggestions({ threadId, accountId, messages, noReply }: SmartReplySuggestionsProps) {
  const [replies, setReplies] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [available, setAvailable] = useState(false);
  const checkedRef = useRef(false);
  const requestRef = useRef<AbortController | null>(null);
  const openComposer = useComposerStore((s) => s.openComposer);

  useEffect(() => {
    if (checkedRef.current) return;
    checkedRef.current = true;
    isAiAvailable().then(setAvailable).catch(() => setAvailable(false));
  }, []);

  useEffect(() => () => requestRef.current?.abort(), []);

  const loadReplies = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const result = await generateSmartReplies(threadId, accountId, messages, { signal: controller.signal });
      if (!controller.signal.aborted) setReplies(result);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof AiError && err.code === "ABORTED")) return;
      setError(aiErrorMessage(err));
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setLoading(false);
      }
    }
  }, [threadId, accountId, messages]);

  // Load when available, and again when a new message arrives in the thread.
  const version = `${threadId}:${threadFingerprint(messages)}`;
  const loadedVersionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!available || messages.length === 0 || noReply || loadedVersionRef.current === version) return;
    loadedVersionRef.current = version;
    setReplies(null);
    void loadReplies();
  }, [available, messages.length, noReply, version, loadReplies]);

  const handleRefresh = useCallback(async () => {
    await deleteAiResult(accountId, threadId, "smart_replies");
    setReplies(null);
    await loadReplies();
  }, [accountId, threadId, loadReplies]);

  const handleReplyClick = useCallback((replyText: string) => {
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage) return;

    const replyTo = lastMessage.reply_to ?? lastMessage.from_address;
    // The suggestion becomes an editable draft: nothing is sent from here.
    openComposer({
      mode: "reply",
      to: replyTo ? [replyTo] : [],
      subject: `Re: ${lastMessage.subject ?? ""}`,
      bodyHtml: `<p>${escapeHtml(replyText)}</p>`,
      threadId: lastMessage.thread_id,
      inReplyToMessageId: lastMessage.id,
    });
  }, [messages, openComposer]);

  if (!available || messages.length === 0 || noReply) return null;

  return (
    <div className="mx-4 my-2 p-3 rounded-lg bg-accent/5 border border-accent/20">
      <div className="flex items-center gap-2 mb-2">
        <AiMark />
        <span className="text-xs font-medium text-accent flex-1">Risposte rapide</span>
        <button
          onClick={() => void handleRefresh()}
          disabled={loading}
          className="p-0.5 text-text-tertiary hover:text-accent transition-colors disabled:opacity-50"
          title={error ? "Riprova" : "Aggiorna suggerimenti"}
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
        </button>
      </div>
      {loading && !replies && (
        <div className="flex items-center gap-2 text-text-tertiary">
          <div className="w-3 h-3 border-2 border-accent/30 border-t-accent rounded-full animate-spin" />
          <span className="text-xs">Generazione suggerimenti...</span>
        </div>
      )}
      {error && !replies && !loading && <p className="text-xs text-text-tertiary">{error}</p>}
      {replies && (
        <div className="flex flex-wrap gap-2">
          {replies.map((reply, i) => (
            <button
              key={i}
              onClick={() => handleReplyClick(reply)}
              className="px-3 py-1.5 text-xs text-text-primary bg-bg-primary border border-border-primary rounded-full hover:bg-bg-hover hover:border-accent/40 transition-colors max-w-[280px] truncate"
              title={reply}
            >
              {reply}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
