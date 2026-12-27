import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { ChevronRight, RefreshCw } from "lucide-react";
import { aiErrorMessage, AiError, isFixedInAiSettings } from "@/services/ai/errors";
import {
  generateThreadSummary,
  isLongThread,
  isSummaryCollapsed,
  parseThreadSummary,
  readSavedThreadSummary,
  setSummaryCollapsed,
} from "@/services/ai/threadSummary";
import { AUTOMATIC_DWELL_MS } from "@/services/ai/dwell";
import { threadFingerprint } from "@/services/db/aiResults";
import { isAiFeatureUsable } from "@/services/ai/features";
import { useAiFeature } from "@/hooks/useAiFeature";
import { useAiAvailable } from "@/hooks/useAiAvailable";
import { AI_MARK_TOOLTIP } from "@/components/ui/AiMark";
import { AiSettingsLink, type ShownAiError } from "@/components/ui/AiSettingsLink";
import { modelName } from "@/services/ai/types";
import { useAccountStore } from "@/stores/accountStore";
import type { DbMessage } from "@/services/db/messages";

interface ThreadSummaryProps {
  threadId: string;
  accountId: string;
  messages: DbMessage[];
}

interface ShownSummary {
  text: string;
  model: string | null;
  servedBy: string | null;
}

function SummaryLists({ text, dimmed, partial }: { text: string; dimmed?: boolean; partial?: boolean }) {
  const { points, actions } = parseThreadSummary(text, { partial });
  if (points.length === 0 && actions.length === 0) return null;
  const title = "text-[0.6875rem] font-semibold text-text-tertiary";
  const list = "list-disc pl-4 space-y-0.5 text-xs leading-relaxed";
  return (
    <div className={`space-y-1 ${dimmed ? "opacity-60" : ""}`}>
      {points.length > 0 && (
        <>
          <div className={title}>Di cosa si parla</div>
          <ul className={`${list} text-text-secondary`}>
            {points.map((point, i) => (
              <li key={i}>{point}</li>
            ))}
          </ul>
        </>
      )}
      {actions.length > 0 && (
        <>
          <div className={`${title} pt-1`}>Da fare</div>
          <ul className={`${list} text-text-primary`}>
            {actions.map((action, i) => (
              <li key={i}>{action}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/**
 * The summary on top of a conversation. A long conversation gets it by
 * itself when the automatic summary is on; otherwise a quiet button offers
 * it. It is written from the whole conversation, shown while it arrives,
 * and kept until a new message makes it out of date.
 */
export function ThreadSummary(props: ThreadSummaryProps) {
  // A card belongs to one thread: another thread starts from nothing.
  return <ThreadSummaryCard key={`${props.accountId}:${props.threadId}`} {...props} />;
}

function ThreadSummaryCard({ threadId, accountId, messages }: ThreadSummaryProps) {
  const automatic = useAiFeature("thread_summary");
  const available = useAiAvailable();
  const [shown, setShown] = useState<ShownSummary | null>(null);
  const [stale, setStale] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ShownAiError | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  /** The state of the thread for which the saved summary has been read. */
  const [ready, setReady] = useState<string | null>(null);

  const reader = useAccountStore((s) => {
    const account = s.accounts.find((a) => a.id === accountId);
    if (!account) return undefined;
    return account.displayName ? `${account.displayName} <${account.email}>` : account.email;
  });

  const version = threadFingerprint(messages);
  const long = useMemo(() => isLongThread(messages), [messages]);

  const requestRef = useRef<AbortController | null>(null);
  const collapsedReadRef = useRef(false);
  const versionRef = useRef(version);
  versionRef.current = version;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  /** The state of the thread an automatic summary was last started for. */
  const attemptedRef = useRef<string | null>(null);

  // Leaving the thread stops a summary that is still being written.
  useEffect(() => () => requestRef.current?.abort(), []);

  // Read what is saved for this thread, and again when a message arrives.
  const hasMessages = messages.length > 0;
  useEffect(() => {
    if (!available || !hasMessages) return;
    let cancelled = false;
    Promise.all([
      isSummaryCollapsed(accountId, threadId),
      readSavedThreadSummary(accountId, threadId, messagesRef.current),
    ])
      .then(([isCollapsed, saved]) => {
        if (cancelled) return;
        if (!collapsedReadRef.current) {
          collapsedReadRef.current = true;
          setCollapsed(isCollapsed);
        }
        if (saved) {
          setShown((current) =>
            current && current.text === saved.text ? current : { text: saved.text, model: saved.model, servedBy: null },
          );
          setStale(!saved.current);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setReady(version);
      });
    return () => {
      cancelled = true;
    };
  }, [available, hasMessages, accountId, threadId, version]);

  const generate = useCallback(
    async (force: boolean, automatic = false) => {
      requestRef.current?.abort();
      const controller = new AbortController();
      requestRef.current = controller;
      const startedFor = versionRef.current;
      setLoading(true);
      setError(null);
      setDraft(null);
      try {
        const result = await generateThreadSummary(threadId, accountId, messagesRef.current, {
          signal: controller.signal,
          force,
          automatic,
          reader,
          onDelta: (delta) => setDraft((current) => (current ?? "") + delta),
          onRestart: () => setDraft(null),
        });
        if (controller.signal.aborted) return;
        setShown({ text: result.text, model: result.model, servedBy: result.servedBy });
        // A message may have arrived while this was being written.
        setStale(versionRef.current !== startedFor);
        setDraft(null);
      } catch (err) {
        if (controller.signal.aborted || (err instanceof AiError && err.code === "ABORTED")) return;
        setDraft(null);
        // Nobody asked for this one: at the day's limit, or once switched
        // off, the button to ask for it is all there is to show.
        if (automatic && err instanceof AiError && (err.code === "DAILY_LIMIT" || err.code === "NOT_CONFIGURED")) return;
        setError({ text: aiErrorMessage(err), inSettings: isFixedInAiSettings(err) });
      } finally {
        if (requestRef.current === controller) {
          requestRef.current = null;
          setLoading(false);
        }
      }
    },
    [threadId, accountId, reader],
  );

  // The automatic summary: long conversations only, never for a closed card,
  // once for each state of the thread (after an error it waits for "Riprova"),
  // and only when the user stays on the thread: going through the list with
  // the keyboard must not send a conversation to the model at every step.
  const wantsAutomatic = automatic && long && !collapsed && (shown === null || stale);
  const [dwelling, setDwelling] = useState(false);
  useEffect(() => {
    if (!wantsAutomatic || ready !== version || loading || attemptedRef.current === version) return;
    setDwelling(true);
    let left = false;
    const timer = setTimeout(() => {
      setDwelling(false);
      attemptedRef.current = version;
      // The switch is asked again now: it may have been turned off in another
      // window since this one last looked.
      void isAiFeatureUsable("thread_summary")
        .catch(() => false)
        .then((on) => {
          if (on && !left) void generate(false, true);
        });
    }, AUTOMATIC_DWELL_MS);
    return () => {
      left = true;
      clearTimeout(timer);
      setDwelling(false);
    };
  }, [wantsAutomatic, ready, version, loading, generate]);

  const toggleCollapsed = useCallback(() => {
    const next = !collapsed;
    collapsedReadRef.current = true;
    setCollapsed(next);
    void setSummaryCollapsed(accountId, threadId, next);
  }, [collapsed, accountId, threadId]);

  if (!available || !hasMessages) return null;

  // The card is already there while the automatic summary waits to start,
  // so nothing jumps when the text begins to arrive.
  const busy = loading || dwelling;
  const hasCard = shown !== null || busy || error !== null;
  if (!hasCard) {
    if (ready !== version) return null;
    // About to start by itself: no button flashing before the card.
    if (wantsAutomatic && attemptedRef.current !== version) return null;
    return (
      <div className="mx-4 my-1">
        <button
          onClick={() => {
            if (collapsed) toggleCollapsed();
            void generate(false);
          }}
          title="Riassumi la conversazione con l'AI"
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs text-text-tertiary hover:text-accent hover:bg-accent/5 transition-colors"
        >
          <span aria-hidden="true">✦</span> Riassumi
        </button>
      </div>
    );
  }

  const writtenBy = shown ? [shown.servedBy, shown.model && modelName(shown.model)].filter(Boolean).join(" · ") : "";
  // What has arrived replaces the skeleton once there is a line to show.
  const arrivingLines = draft ? parseThreadSummary(draft, { partial: true }) : null;
  const arriving = arrivingLines !== null && arrivingLines.points.length + arrivingLines.actions.length > 0;

  return (
    <div className="mx-4 my-2 rounded-lg bg-accent/5 border border-accent/20">
      <div className="flex items-center gap-1 px-3 py-2">
        <button
          onClick={toggleCollapsed}
          aria-expanded={!collapsed}
          className="flex items-center gap-2 flex-1 min-w-0 text-left"
        >
          <ChevronRight
            size={14}
            className={`text-text-tertiary transition-transform shrink-0 ${collapsed ? "" : "rotate-90"}`}
          />
          <span className="text-xs font-medium text-accent">Riassunto</span>
          <span
            title={writtenBy ? `${AI_MARK_TOOLTIP}\nScritto da: ${writtenBy}` : AI_MARK_TOOLTIP}
            className="text-[0.6875rem] text-accent/80 truncate cursor-help"
          >
            <span aria-hidden="true">✦</span> AI · può contenere errori
          </span>
        </button>
        {!busy && (
          <button
            onClick={() => void generate(true)}
            title="Rigenera il riassunto"
            aria-label="Rigenera il riassunto"
            className="p-1 text-text-tertiary hover:text-accent transition-colors rounded"
          >
            <RefreshCw size={12} />
          </button>
        )}
      </div>
      {!collapsed && (
        <div className="px-3 pb-3 space-y-2">
          {stale && (
            <p className="text-xs text-text-secondary">
              {busy ? (
                "Ci sono nuovi messaggi: aggiorno il riassunto…"
              ) : (
                <>
                  Ci sono nuovi messaggi.{" "}
                  <button onClick={() => void generate(false)} className="text-accent hover:underline">
                    Aggiorna il riassunto
                  </button>
                </>
              )}
            </p>
          )}
          {error && (
            <p role="alert" className="text-xs text-text-secondary">
              {error.text}{" "}
              <button onClick={() => void generate(false)} className="text-accent hover:underline">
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
          {arriving && draft ? (
            <SummaryLists text={draft} partial />
          ) : (
            <>
              {busy && !shown && (
                <div role="status" aria-label="Sto scrivendo il riassunto" className="space-y-1.5 py-0.5 animate-pulse">
                  <div className="h-2.5 rounded bg-accent/15 w-11/12" />
                  <div className="h-2.5 rounded bg-accent/15 w-9/12" />
                  <div className="h-2.5 rounded bg-accent/15 w-10/12" />
                </div>
              )}
              {shown && <SummaryLists text={shown.text} dimmed={busy} />}
            </>
          )}
        </div>
      )}
    </div>
  );
}
