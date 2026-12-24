import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, Check, Copy, CornerUpLeft, RefreshCw, Square, Trash2, X } from "lucide-react";
import { ASSISTANT_SUGGESTIONS, type AssistantPhase, type AssistantSource } from "@/services/ai/assistant";
import { askAssistant, regenerateAssistant, stopAssistant } from "@/services/ai/assistantSession";
import type { DbMessage } from "@/services/db/messages";
import { useAccountStore } from "@/stores/accountStore";
import { assistantChatKey, assistantTurns, useAssistantStore, type AssistantTurn } from "@/stores/assistantStore";
import { useUIStore } from "@/stores/uiStore";
import { AI_MARK_TOOLTIP } from "@/components/ui/AiMark";
import { AssistantText } from "./AssistantText";
import { openMailThread } from "./openMailThread";

interface AssistantPanelProps {
  accountId: string;
  /** The open conversation; null for the chat about the mailbox alone. */
  threadId: string | null;
  /** The open conversation's messages, already loaded by the reader. */
  messages?: DbMessage[];
  onClose: () => void;
  /** Puts a draft in the reply editor of the open conversation. */
  onUseDraft?: (text: string) => void;
}

const PHASE_TEXT: Record<AssistantPhase, string> = {
  reading: "Leggo la conversazione…",
  deciding: "Capisco cosa serve…",
  searching: "Cerco nella posta…",
  writing: "Scrivo…",
};

/** The focus requests already answered: a panel rebuilt for another conversation must not take the focus again. */
let handledFocusRequest = 0;

function senderName(from: string): string {
  return from.replace(/\s*<[^<>]*>$/, "").trim() || from || "Sconosciuto";
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function CopyButton({ text, label = "Copia" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const handleCopy = async () => {
    if (!(await copyText(text))) return;
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center gap-1 text-xs text-text-tertiary hover:text-text-primary transition-colors"
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
      {copied ? "Copiato" : label}
    </button>
  );
}

function SourceChips({
  turn,
  onOpen,
}: {
  turn: AssistantTurn;
  onOpen: (source: AssistantSource) => void;
}) {
  const cited = turn.cited
    .map((n) => turn.sources.find((s) => s.n === n))
    .filter((s): s is AssistantSource => s !== undefined);
  // Nothing cited after a search: the mail that was read is still worth a click.
  const shown = cited.length > 0 ? cited : turn.searchedMailbox ? turn.sources : [];
  if (shown.length === 0) return null;

  return (
    <div className="mt-2">
      <div className="text-[0.6875rem] text-text-tertiary mb-1">{cited.length > 0 ? "Fonti" : "Mail consultate"}</div>
      <div className="flex flex-col gap-1">
        {shown.map((source) => (
          <button
            key={source.n}
            type="button"
            onClick={() => onOpen(source)}
            title={`Apri: ${source.subject || "(senza oggetto)"}`}
            aria-label={`Apri: ${source.subject || "(senza oggetto)"}`}
            className="flex items-start gap-2 w-full text-left px-2 py-1.5 rounded-md bg-bg-secondary hover:bg-bg-hover border border-border-secondary transition-colors"
          >
            <span className="mt-0.5 inline-flex items-center justify-center px-1 min-w-4 h-4 rounded text-[0.625rem] font-medium bg-accent/10 text-accent shrink-0">
              {source.n}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium text-text-primary truncate">
                {source.subject || "(senza oggetto)"}
              </span>
              <span className="block text-[0.6875rem] text-text-tertiary truncate">
                {senderName(source.from)} · {new Date(source.date).toLocaleDateString()}
              </span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

function TurnView({
  turn,
  isLast,
  busy,
  onRegenerate,
  onOpenSource,
  onUseDraft,
}: {
  turn: AssistantTurn;
  isLast: boolean;
  busy: boolean;
  onRegenerate: () => void;
  onOpenSource: (source: AssistantSource) => void;
  onUseDraft?: (text: string) => void;
}) {
  const working = turn.status === "working";
  const isDraft = turn.intent === "draft";
  const hasAnswer = turn.answer.trim().length > 0;
  const canRegenerate = isLast && !busy;

  return (
    <div className="space-y-2" data-testid="assistant-turn" data-status={turn.status}>
      {/* The question */}
      <div className="flex justify-end">
        <div className="max-w-[90%] px-3 py-1.5 rounded-lg bg-accent/10 text-sm text-text-primary whitespace-pre-wrap break-words">
          {turn.question}
        </div>
      </div>

      {/* The answer */}
      <div>
        {working && !hasAnswer && (
          <div className="flex items-center gap-2 text-xs text-text-tertiary" role="status">
            <div className="w-3 h-3 border-2 border-accent/30 border-t-accent rounded-full animate-spin" />
            {PHASE_TEXT[turn.phase ?? "writing"]}
          </div>
        )}

        {hasAnswer && isDraft && (
          <div className="rounded-md bg-accent/5 border border-accent/20" data-testid="assistant-draft">
            <div className="px-3 py-1.5 border-b border-accent/20 text-xs font-medium text-accent">
              Bozza di risposta
            </div>
            <div className="px-3 py-2 text-sm text-text-primary leading-relaxed whitespace-pre-wrap break-words">
              {turn.answer}
            </div>
            {turn.status === "done" && (
              <div className="flex items-center gap-3 px-3 py-2 border-t border-accent/20">
                {onUseDraft && (
                  <button
                    type="button"
                    onClick={() => onUseDraft(turn.answer)}
                    title="Apre la risposta con questo testo, da rivedere prima di inviare"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium text-white bg-accent hover:bg-accent-hover transition-colors"
                  >
                    <CornerUpLeft size={12} />
                    Usa come risposta
                  </button>
                )}
                <CopyButton text={turn.answer} />
              </div>
            )}
          </div>
        )}

        {hasAnswer && !isDraft && (
          <AssistantText text={turn.answer} sources={turn.sources} onOpenSource={onOpenSource} />
        )}

        {turn.status !== "working" && hasAnswer && !isDraft && <SourceChips turn={turn} onOpen={onOpenSource} />}

        {turn.status === "stopped" && (
          <div className="mt-1 text-xs text-text-tertiary">{hasAnswer ? "Risposta interrotta." : "Interrotta."}</div>
        )}

        {turn.status === "error" && (
          <div className="text-xs text-danger" role="alert">
            {turn.error}
            {canRegenerate && (
              <button type="button" onClick={onRegenerate} className="ml-2 underline hover:no-underline">
                Riprova
              </button>
            )}
          </div>
        )}

        {/* Under every answer: the mark, and what can be done with it */}
        {(turn.status === "done" || turn.status === "stopped") && (
          <div className="mt-2 flex items-center gap-3 flex-wrap">
            {hasAnswer && (
              <span className="text-[0.6875rem] text-text-tertiary cursor-help" title={AI_MARK_TOOLTIP}>
                <span aria-hidden="true">✦</span> AI · può contenere errori
              </span>
            )}
            {hasAnswer && !isDraft && <CopyButton text={turn.answer} />}
            {canRegenerate && (
              <button
                type="button"
                onClick={onRegenerate}
                className="inline-flex items-center gap-1 text-xs text-text-tertiary hover:text-text-primary transition-colors"
              >
                <RefreshCw size={12} />
                Rigenera
              </button>
            )}
          </div>
        )}
        {turn.status === "done" && turn.fellBack && turn.servedBy && (
          <div className="mt-1 text-[0.6875rem] text-text-tertiary">
            Ha risposto {turn.servedBy.label}: il primo modello non era disponibile.
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The chat with the assistant: about the open conversation, or about the
 * account's mailbox when none is open. Its history lives in a store, so the
 * panel can be rebuilt (it is, at every change of conversation) without
 * losing it.
 */
export function AssistantPanel({ accountId, threadId, messages, onClose, onUseDraft }: AssistantPanelProps) {
  const key = assistantChatKey(accountId, threadId);
  const turns = useAssistantStore((s) => assistantTurns(s, key));
  const focusRequest = useUIStore((s) => s.assistantFocusRequest);
  const accountEmail = useAccountStore((s) => s.accounts.find((a) => a.id === accountId)?.email ?? null);
  const [input, setInput] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const last = turns[turns.length - 1];
  const busy = last?.status === "working";
  const chat = { accountId, threadId, messages };

  // The input takes the focus when the user asks for the assistant, not
  // every time the panel is rebuilt for another conversation.
  useEffect(() => {
    if (focusRequest === handledFocusRequest) return;
    handledFocusRequest = focusRequest;
    inputRef.current?.focus();
  }, [focusRequest]);

  // Follow the answer as it grows.
  const lastAnswerLength = last?.answer.length ?? 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, lastAnswerLength, last?.status]);

  const send = useCallback(
    (question: string) => {
      if (!question.trim() || busy) return;
      setNotice(null);
      setInput("");
      void askAssistant({ accountId, threadId, messages }, question);
    },
    [accountId, threadId, messages, busy],
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send(input);
    } else if (e.key === "Escape") {
      // Back to the conversation: the app's own keys work again.
      e.currentTarget.blur();
    }
  };

  const handleOpenSource = useCallback(async (source: AssistantSource) => {
    setNotice(null);
    const opened = await openMailThread(source.accountId, source.threadId);
    if (!opened) setNotice("Non trovo più questa conversazione.");
  }, []);

  const handleClear = () => {
    if (busy) stopAssistant(chat);
    useAssistantStore.getState().clearChat(key);
    setNotice(null);
    inputRef.current?.focus();
  };

  return (
    <div
      className="w-72 @[860px]:w-80 @[1040px]:w-96 h-full border-l border-border-primary bg-bg-primary flex flex-col shrink-0"
      data-testid="assistant-panel"
    >
      {/* Header */}
      <div className="flex items-center gap-2 px-4 py-3 border-b border-border-secondary shrink-0">
        <h3 className="text-sm font-semibold text-text-primary flex-1 min-w-0 truncate">
          <span aria-hidden="true" className="text-accent mr-1">✦</span>
          Assistente
        </h3>
        {turns.length > 0 && (
          <button
            type="button"
            onClick={handleClear}
            title="Svuota la chat"
            aria-label="Svuota la chat"
            className="p-1 text-text-tertiary hover:text-text-primary transition-colors"
          >
            <Trash2 size={14} />
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          title="Chiudi l'assistente"
          aria-label="Chiudi l'assistente"
          className="p-1 text-text-tertiary hover:text-text-primary transition-colors"
        >
          <X size={16} />
        </button>
      </div>

      {/* The chat */}
      <div ref={scrollRef} role="log" aria-label="Chat con l'assistente" className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-4">
        {turns.length === 0 && threadId !== null && (
          <div className="space-y-3">
            <p className="text-xs text-text-tertiary">
              Chiedi qualcosa su questa conversazione. Se serve, cerco anche nel resto della posta.
            </p>
            <div className="flex flex-wrap gap-1.5">
              {ASSISTANT_SUGGESTIONS.map((suggestion) => (
                <button
                  key={suggestion.id}
                  type="button"
                  onClick={() => send(suggestion.label)}
                  className="px-2.5 py-1 rounded-full text-xs text-text-secondary bg-bg-secondary hover:bg-bg-hover hover:text-text-primary border border-border-secondary transition-colors"
                >
                  {suggestion.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {turns.length === 0 && threadId === null && (
          <p className="text-xs text-text-tertiary">
            Nessuna conversazione aperta: chiedi qualcosa sulla posta{accountEmail ? ` di ${accountEmail}` : ""} e cerco
            lì la risposta.
          </p>
        )}

        {turns.map((turn, index) => (
          <TurnView
            key={turn.id}
            turn={turn}
            isLast={index === turns.length - 1}
            busy={busy}
            onRegenerate={() => void regenerateAssistant(chat)}
            onOpenSource={handleOpenSource}
            onUseDraft={threadId !== null ? onUseDraft : undefined}
          />
        ))}
      </div>

      {notice && (
        <div className="px-4 py-1.5 text-xs text-danger border-t border-border-secondary shrink-0" role="alert">
          {notice}
        </div>
      )}

      {/* Input */}
      <div className="px-3 py-3 border-t border-border-secondary shrink-0">
        <div className="flex items-end gap-2 rounded-md border border-border-primary bg-bg-secondary px-2 py-1.5 focus-within:border-accent transition-colors">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            rows={2}
            placeholder={threadId !== null ? "Chiedi all'assistente…" : "Chiedi qualcosa sulla tua posta…"}
            aria-label="Domanda per l'assistente"
            className="flex-1 min-w-0 resize-none bg-transparent text-sm text-text-primary outline-none placeholder:text-text-tertiary max-h-32"
          />
          {busy ? (
            <button
              type="button"
              onClick={() => stopAssistant(chat)}
              title="Interrompi"
              aria-label="Interrompi"
              className="p-1.5 rounded-md text-white bg-accent hover:bg-accent-hover transition-colors shrink-0"
            >
              <Square size={12} fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => send(input)}
              disabled={!input.trim()}
              title="Invia (Invio)"
              aria-label="Invia la domanda"
              className="p-1.5 rounded-md text-white bg-accent hover:bg-accent-hover disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0"
            >
              <ArrowUp size={12} />
            </button>
          )}
        </div>
        <div className="mt-1 text-[0.625rem] text-text-tertiary">Invio per inviare · Maiusc+Invio per andare a capo</div>
      </div>
    </div>
  );
}

/** Forgets which focus requests were answered (tests). */
export function resetAssistantPanelFocus(): void {
  handledFocusRequest = 0;
}
