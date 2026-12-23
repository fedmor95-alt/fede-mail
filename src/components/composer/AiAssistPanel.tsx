import { useState, useEffect, useRef } from "react";
import type { Editor } from "@tiptap/react";
import { Wand2, ArrowDown, Briefcase } from "lucide-react";
import { isAiAvailable } from "@/services/ai/router";
import {
  composeFromPrompt,
  generateReply,
  transformText,
  type TransformType,
} from "@/services/ai/aiService";
import { aiErrorMessage, AiError } from "@/services/ai/errors";
import { loadThreadMessagesForAi } from "@/services/ai/context";
import { useComposerStore } from "@/stores/composerStore";
import { AiMark } from "@/components/ui/AiMark";
import type { DbMessage } from "@/services/db/messages";

interface AiAssistPanelProps {
  editor: Editor | null;
  isReplyMode: boolean;
  /** The thread being answered, when the caller already has it as text. */
  threadMessages?: string[];
  /** Mail account and thread being answered: the panel reads the thread itself. */
  accountId?: string | null;
  threadId?: string | null;
}

export function AiAssistPanel({ editor, isReplyMode, threadMessages, accountId, threadId }: AiAssistPanelProps) {
  const [prompt, setPrompt] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  const setBodyHtml = useComposerStore((s) => s.setBodyHtml);
  const requestRef = useRef<AbortController | null>(null);

  // Check availability on mount
  useEffect(() => {
    isAiAvailable().then(setAvailable).catch(() => setAvailable(false));
  }, []);

  // Closing the panel stops a request that is still running.
  useEffect(() => () => requestRef.current?.abort(), []);

  if (available === null) return null;
  if (!available) return null;

  const canReply = !!threadMessages?.length || (!!accountId && !!threadId);

  /** Runs one request, showing an Italian reason when it fails. */
  const run = async (work: (signal: AbortSignal) => Promise<void>) => {
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      await work(controller.signal);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof AiError && err.code === "ABORTED")) return;
      setError(aiErrorMessage(err));
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
      setLoading(false);
    }
  };

  const applyToEditor = (html: string) => {
    if (!editor) return;
    editor.chain().focus().setContent(html).run();
    setBodyHtml(editor.getHTML());
  };

  const handleCompose = () => {
    if (!prompt.trim() || loading) return;
    void run(async (signal) => {
      const result = await composeFromPrompt(prompt.trim(), { signal });
      if (signal.aborted) return;
      applyToEditor(result);
      setPrompt("");
    });
  };

  const handleGenerateReply = () => {
    if (loading || !canReply) return;
    void run(async (signal) => {
      let thread: DbMessage[] | string[] = threadMessages ?? [];
      if (thread.length === 0 && accountId && threadId) {
        thread = await loadThreadMessagesForAi(accountId, threadId);
      }
      if (thread.length === 0) {
        setError("Non trovo la conversazione a cui rispondere.");
        return;
      }
      const result = await generateReply(thread, prompt.trim() || undefined, { signal });
      if (signal.aborted) return;
      applyToEditor(result);
      setPrompt("");
    });
  };

  const handleTransform = (type: TransformType) => {
    if (!editor || loading) return;
    const html = editor.getHTML();
    if (!html || html === "<p></p>") return;
    void run(async (signal) => {
      const result = await transformText(html, type, { signal });
      if (!signal.aborted) applyToEditor(result);
    });
  };

  return (
    <div className="px-3 py-2 border-b border-border-secondary bg-accent/5">
      <div className="flex items-center gap-2 mb-2">
        <AiMark />
        <span className="text-xs font-medium text-accent flex-1">Assistente di scrittura</span>
        {loading && (
          <button
            onClick={() => requestRef.current?.abort()}
            className="text-xs text-text-tertiary hover:text-text-primary transition-colors"
          >
            Annulla
          </button>
        )}
      </div>

      {/* Prompt input */}
      <div className="flex items-center gap-2 mb-2">
        <input
          type="text"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (isReplyMode) handleGenerateReply();
              else handleCompose();
            }
          }}
          placeholder={isReplyMode ? "Istruzioni per la risposta (facoltative)..." : "Descrivi cosa scrivere..."}
          className="flex-1 px-2 py-1 text-xs bg-bg-tertiary border border-border-primary rounded outline-none focus:border-accent text-text-primary placeholder:text-text-tertiary"
          disabled={loading}
        />
        {isReplyMode ? (
          <button
            onClick={handleGenerateReply}
            disabled={loading || !canReply}
            className="px-2 py-1 text-xs bg-accent text-white rounded hover:bg-accent-hover transition-colors disabled:opacity-50 flex items-center gap-1"
          >
            {loading ? "..." : "Genera risposta"}
          </button>
        ) : (
          <button
            onClick={handleCompose}
            disabled={loading || !prompt.trim()}
            className="px-2 py-1 text-xs bg-accent text-white rounded hover:bg-accent-hover transition-colors disabled:opacity-50 flex items-center gap-1"
          >
            {loading ? "..." : "Genera"}
          </button>
        )}
      </div>

      {/* Quick actions */}
      <div className="flex items-center gap-1.5">
        <span className="text-xs text-text-tertiary mr-1">Trasforma:</span>
        <QuickAction
          icon={<Wand2 size={11} />}
          label="Migliora"
          onClick={() => handleTransform("improve")}
          disabled={loading}
        />
        <QuickAction
          icon={<ArrowDown size={11} />}
          label="Più breve"
          onClick={() => handleTransform("shorten")}
          disabled={loading}
        />
        <QuickAction
          icon={<Briefcase size={11} />}
          label="Più formale"
          onClick={() => handleTransform("formalize")}
          disabled={loading}
        />
      </div>

      {error && (
        <p className="text-xs text-danger mt-1">{error}</p>
      )}
    </div>
  );
}

function QuickAction({
  icon,
  label,
  onClick,
  disabled,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  disabled: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="flex items-center gap-1 px-2 py-0.5 text-xs text-text-secondary hover:text-text-primary bg-bg-tertiary hover:bg-bg-hover rounded border border-border-primary transition-colors disabled:opacity-50"
    >
      {icon}
      {label}
    </button>
  );
}
