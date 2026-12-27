import { useState, useCallback, useRef, useEffect } from "react";
import { RefreshCw } from "lucide-react";
import { generateSmartReplies, getSavedSmartReplies } from "@/services/ai/aiService";
import { AUTOMATIC_DWELL_MS } from "@/services/ai/dwell";
import { aiErrorMessage, AiError, isFixedInAiSettings } from "@/services/ai/errors";
import { deleteAiResult, threadFingerprint } from "@/services/db/aiResults";
import { useComposerStore } from "@/stores/composerStore";
import { escapeHtml } from "@/utils/sanitize";
import { AiMark } from "@/components/ui/AiMark";
import { AiSettingsLink, type ShownAiError } from "@/components/ui/AiSettingsLink";
import { useAiFeature } from "@/hooks/useAiFeature";
import { useOwnAddresses } from "@/hooks/useOwnAddresses";
import type { DbMessage } from "@/services/db/messages";

interface SmartReplySuggestionsProps {
  threadId: string;
  accountId: string;
  messages: DbMessage[];
  noReply?: boolean;
}

/**
 * Short replies offered below a conversation whose last message was
 * received. The saved ones are shown at once; new ones are asked for by
 * themselves when the conversation stays open, or with a click.
 */
export function SmartReplySuggestions({ threadId, accountId, messages, noReply }: SmartReplySuggestionsProps) {
  const [replies, setReplies] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ShownAiError | null>(null);
  const available = useAiFeature("smart_replies");
  /** Nothing was asked for by itself: the button to ask is offered instead. */
  const [offered, setOffered] = useState(false);
  /** The user asked, and there was nothing to suggest. */
  const [nothingFound, setNothingFound] = useState(false);
  const own = useOwnAddresses();
  const requestRef = useRef<AbortController | null>(null);
  const openComposer = useComposerStore((s) => s.openComposer);

  useEffect(() => () => requestRef.current?.abort(), []);

  const loadReplies = useCallback(async (automatic = false) => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    setError(null);
    setOffered(false);
    setNothingFound(false);
    try {
      const result = await generateSmartReplies(threadId, accountId, messages, {
        signal: controller.signal,
        automatic,
      });
      if (controller.signal.aborted) return;
      setReplies(result);
      setNothingFound(!automatic && result.length === 0);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof AiError && err.code === "ABORTED")) return;
      // Nobody asked for these: at the day's limit the button to ask is enough.
      if (automatic && err instanceof AiError && err.code === "DAILY_LIMIT") setOffered(true);
      else setError({ text: aiErrorMessage(err), inSettings: isFixedInAiSettings(err) });
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setLoading(false);
      }
    }
  }, [threadId, accountId, messages]);

  // There is nothing to answer in what the user wrote last.
  const lastFrom = messages[messages.length - 1]?.from_address?.trim().toLowerCase();
  const answered = !!lastFrom && own.addresses.some((address) => address.trim().toLowerCase() === lastFrom);
  const wanted = available && messages.length > 0 && !noReply && own.loaded && !answered;

  // Load when wanted, and again when a new message arrives in the thread.
  const version = `${threadId}:${threadFingerprint(messages)}`;
  const loadedVersionRef = useRef<string | null>(null);
  const latest = useRef({ loadReplies, messages });
  latest.current = { loadReplies, messages };
  useEffect(() => {
    if (!wanted || loadedVersionRef.current === version) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setReplies(null);
    setError(null);
    setOffered(false);
    setNothingFound(false);
    void getSavedSmartReplies(threadId, accountId, latest.current.messages)
      .catch(() => null)
      .then((saved) => {
        if (left) return;
        if (saved) {
          loadedVersionRef.current = version;
          setReplies(saved);
          return;
        }
        timer = setTimeout(() => {
          loadedVersionRef.current = version;
          void latest.current.loadReplies(true);
        }, AUTOMATIC_DWELL_MS);
      });
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [wanted, version, threadId, accountId]);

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
      threadAccountId: lastMessage.account_id,
      inReplyToMessageId: lastMessage.id,
    });
  }, [messages, openComposer]);

  if (!wanted) return null;
  // Asked by itself, a model had nothing to suggest: only the button to ask again is left.
  if (offered || (replies?.length === 0 && !loading && !nothingFound && !error)) {
    return (
      <div className="mx-4 my-1">
        <button
          onClick={() => void handleRefresh()}
          title="Proponi risposte rapide con l'AI"
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs text-text-tertiary hover:text-accent hover:bg-accent/5 transition-colors"
        >
          <span aria-hidden="true">✦</span> Proponi risposte
        </button>
      </div>
    );
  }
  if (!replies && !loading && !error) return null;

  return (
    <div className="mx-4 my-2 p-3 rounded-lg bg-accent/5 border border-accent/20">
      <div className="flex items-center gap-2 mb-2">
        <AiMark />
        <span className="text-xs font-medium text-accent flex-1">Risposte rapide</span>
        <button
          onClick={() => void handleRefresh()}
          disabled={loading}
          className="p-0.5 text-text-tertiary hover:text-accent transition-colors disabled:opacity-50"
          title="Aggiorna suggerimenti"
          aria-label="Aggiorna suggerimenti"
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
        </button>
      </div>
      {loading && !replies && (
        <div role="status" className="flex items-center gap-2 text-text-tertiary">
          <div className="w-3 h-3 border-2 border-accent/30 border-t-accent rounded-full animate-spin" />
          <span className="text-xs">Generazione suggerimenti...</span>
        </div>
      )}
      {error && !replies && !loading && (
        <p role="alert" className="text-xs text-text-secondary">
          {error.text}{" "}
          <button type="button" onClick={() => void handleRefresh()} className="text-accent hover:underline">
            Riprova
          </button>
          {error.inSettings && (
            <>
              {" "}
              <AiSettingsLink />
            </>
          )}
        </p>
      )}
      {nothingFound && !loading && (
        <p role="status" className="text-xs text-text-tertiary">
          Nessuna risposta da proporre.
        </p>
      )}
      {replies && replies.length > 0 && (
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
