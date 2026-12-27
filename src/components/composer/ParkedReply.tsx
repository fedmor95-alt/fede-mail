import { useEffect, useState } from "react";
import { navigateToThread } from "@/router/navigate";
import { useComposerStore } from "@/stores/composerStore";
import { useThreadStore } from "@/stores/threadStore";

/** Long enough for the conversation to open: a reply just started never shows the notice. */
const DELAY_MS = 700;

/**
 * A reply left open in a conversation that is no longer on screen: nothing
 * of it is lost, and from here one goes back to it.
 */
export function ParkedReply({ onOpenWindow }: { onOpenWindow: () => void }) {
  const subject = useComposerStore((s) => s.subject);
  const threadId = useComposerStore((s) => s.threadId);
  const [shown, setShown] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setShown(true), DELAY_MS);
    return () => clearTimeout(timer);
  }, []);

  if (!shown || !threadId) return null;

  const resume = () => {
    if (useThreadStore.getState().threadMap.has(threadId)) navigateToThread(threadId);
    // The conversation is not in the list on screen: the reply opens over it.
    else useComposerStore.getState().setViewMode("fullpage");
  };

  return (
    <div
      role="status"
      className="fixed bottom-4 right-4 z-40 max-w-sm bg-bg-primary border border-border-primary rounded-lg glass-modal px-4 py-3"
    >
      <p className="text-xs text-text-tertiary">Hai una risposta non inviata</p>
      <p className="text-sm text-text-primary truncate">{subject || "(Nessun oggetto)"}</p>
      <div className="mt-2 flex items-center gap-4 text-xs font-medium">
        <button onClick={resume} className="text-accent hover:text-accent-hover">
          Riprendi
        </button>
        <button onClick={onOpenWindow} className="text-text-secondary hover:text-text-primary">
          Apri in una finestra
        </button>
      </div>
    </div>
  );
}
