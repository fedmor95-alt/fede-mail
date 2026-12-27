import { useRef } from "react";
import { CSSTransition } from "react-transition-group";
import { undoSend } from "@/services/composer/undoSend";
import { useComposerStore } from "@/stores/composerStore";

const UNDO_DELAY_SECONDS = 5;

export function UndoSendToast() {
  const undoSendVisible = useComposerStore((s) => s.undoSendVisible);
  const sendError = useComposerStore((s) => s.sendError);
  const toastRef = useRef<HTMLDivElement>(null);

  if (sendError !== null && !undoSendVisible) {
    return (
      <div
        role="alert"
        className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 max-w-[min(32rem,90vw)] px-4 py-2.5 flex items-start gap-3 rounded-lg shadow-lg bg-danger text-white text-sm"
      >
        <div className="min-w-0">
          <div className="font-medium">Email non inviata: il messaggio è di nuovo aperto.</div>
          {sendError && <div className="text-xs opacity-90 line-clamp-3 [overflow-wrap:anywhere]">{sendError}</div>}
        </div>
        <button onClick={() => useComposerStore.setState({ sendError: null })} className="shrink-0 font-medium underline">
          Chiudi
        </button>
      </div>
    );
  }

  return (
    <CSSTransition nodeRef={toastRef} in={undoSendVisible} timeout={200} classNames="toast" unmountOnExit>
      <div ref={toastRef} className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 bg-text-primary text-bg-primary rounded-lg shadow-lg overflow-hidden">
        <div className="px-4 py-2.5 flex items-center gap-3">
          <span className="text-sm">Invio email in corso...</span>
          <button
            onClick={undoSend}
            className="text-sm font-medium text-accent hover:text-accent-hover underline"
          >
            Annulla
          </button>
        </div>
        <div className="h-0.5 bg-white/20">
          <div
            className="h-full bg-accent rounded-full"
            style={{ animation: `countdownBar ${UNDO_DELAY_SECONDS}s linear forwards` }}
          />
        </div>
      </div>
    </CSSTransition>
  );
}
