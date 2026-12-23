import { useState, useCallback, useRef, useEffect } from "react";
import { ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import { isAiAvailable } from "@/services/ai/router";
import { summarizeThread } from "@/services/ai/aiService";
import { aiErrorMessage, AiError } from "@/services/ai/errors";
import { deleteAiResult, threadFingerprint } from "@/services/db/aiResults";
import { getSetting } from "@/services/db/settings";
import { AiMark } from "@/components/ui/AiMark";
import type { DbMessage } from "@/services/db/messages";

interface ThreadSummaryProps {
  threadId: string;
  accountId: string;
  messages: DbMessage[];
}

export function ThreadSummary({ threadId, accountId, messages }: ThreadSummaryProps) {
  const [summary, setSummary] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [available, setAvailable] = useState(false);
  const checkedRef = useRef(false);
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (checkedRef.current) return;
    checkedRef.current = true;
    if (messages.length < 2) return;
    Promise.all([isAiAvailable(), getSetting("ai_auto_summarize")])
      .then(([ready, enabled]) => setAvailable(ready && enabled !== "false"))
      .catch(() => setAvailable(false));
  }, [messages.length]);

  // Leaving the thread stops a summary that is still being written.
  useEffect(() => () => requestRef.current?.abort(), []);

  const loadSummary = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const result = await summarizeThread(threadId, accountId, messages, {
        signal: controller.signal,
        onDelta: (delta) => setSummary((current) => (current ?? "") + delta),
        onRestart: () => setSummary(null),
      });
      if (!controller.signal.aborted) setSummary(result);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof AiError && err.code === "ABORTED")) return;
      setSummary(null);
      setError(aiErrorMessage(err));
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setLoading(false);
      }
    }
  }, [threadId, accountId, messages]);

  // Load when available, and again when a new message arrives in the thread
  // (the saved summary no longer matches it).
  const version = `${threadId}:${threadFingerprint(messages)}`;
  const loadedVersionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!available || messages.length < 2 || loadedVersionRef.current === version) return;
    loadedVersionRef.current = version;
    setSummary(null);
    void loadSummary();
  }, [available, messages.length, version, loadSummary]);

  const handleRefresh = useCallback(async () => {
    await deleteAiResult(accountId, threadId, "summary");
    setSummary(null);
    await loadSummary();
  }, [accountId, threadId, loadSummary]);

  if (!available || messages.length < 2) return null;

  return (
    <div className="mx-4 my-2 p-3 rounded-lg bg-accent/5 border border-accent/20">
      <button
        onClick={() => setCollapsed(!collapsed)}
        className="flex items-center gap-2 w-full text-left"
      >
        <AiMark />
        <span className="text-xs font-medium text-accent flex-1">Riepilogo</span>
        {(summary || error) && !loading && (
          <span
            role="button"
            tabIndex={0}
            onClick={(e) => { e.stopPropagation(); void handleRefresh(); }}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); e.preventDefault(); void handleRefresh(); } }}
            className="p-0.5 text-text-tertiary hover:text-accent transition-colors cursor-pointer"
            title={error ? "Riprova" : "Aggiorna riepilogo"}
          >
            <RefreshCw size={12} />
          </span>
        )}
        {collapsed ? <ChevronDown size={14} className="text-text-tertiary" /> : <ChevronUp size={14} className="text-text-tertiary" />}
      </button>
      {!collapsed && (
        <div className="mt-2 text-sm text-text-secondary">
          {loading && !summary && (
            <div className="flex items-center gap-2 text-text-tertiary">
              <div className="w-3 h-3 border-2 border-accent/30 border-t-accent rounded-full animate-spin" />
              <span className="text-xs">Generazione riepilogo...</span>
            </div>
          )}
          {summary && <p className="text-xs leading-relaxed whitespace-pre-wrap">{summary}</p>}
          {error && !summary && <p className="text-xs text-text-tertiary">{error}</p>}
        </div>
      )}
    </div>
  );
}
