import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { posToDOMRect, type Editor } from "@tiptap/core";
import { BubbleMenuPlugin } from "@tiptap/extension-bubble-menu";
import { PluginKey } from "@tiptap/pm/state";
import { AiMark } from "@/components/ui/AiMark";
import { formatShortcut } from "@/constants/shortcuts";
import { AiActionButtons, AiPromptInput } from "./AiActions";
import { AI_WRITING_SHORTCUT_LABEL, aiWritingKey } from "./aiWritingExtension";
import { isInOwnArea } from "./scope";
import type { AiWriting } from "./useAiWriting";

/** A selection shorter than this is a word or two: nothing worth rewriting. */
export const MIN_SELECTION_CHARS = 12;

const selectionBarKey = new PluginKey("aiSelectionBar");

/** Whether the selection is a stretch of the user's own text long enough to offer the actions on. */
export function isRewritableSelection(editor: Editor): boolean {
  const { doc, selection } = editor.state;
  if (selection.empty || !editor.isEditable) return false;
  // Not while text is arriving: one job at a time. Text waiting for "Tieni"
  // counts as kept as soon as something else is asked.
  if (aiWritingKey.getState(editor.state)?.phase === "working") return false;
  if (doc.textBetween(selection.from, selection.to, " ").trim().length < MIN_SELECTION_CHARS) return false;
  return isInOwnArea(doc, selection.from, selection.to);
}

interface AiWritingOverlayProps {
  ai: AiWriting;
  editor: Editor | null;
}

/**
 * What is drawn over and inside the editor: the "Aiutami a scrivere" hint on
 * an empty message, the bar that follows the selection, and the bar under
 * the text a model is writing or has just written. Its parent must be
 * `relative` and wrap the editor.
 */
export function AiWritingOverlay({ ai, editor }: AiWritingOverlayProps) {
  if (!editor) return null;
  const idle = ai.state.phase === "idle";

  return (
    <>
      {ai.available && idle && !ai.hasOwnText && !ai.rowOpen && (
        <button
          type="button"
          onClick={ai.openRow}
          className="absolute top-2 right-3 z-10 px-1.5 py-0.5 text-xs rounded text-text-tertiary hover:text-accent hover:bg-accent/10 transition-colors"
          title={`Scrivi due parole e l'AI prepara il testo (${formatShortcut(AI_WRITING_SHORTCUT_LABEL)})`}
        >
          <span aria-hidden="true">✦ </span>Aiutami a scrivere
        </button>
      )}
      {ai.available && <AiSelectionBar ai={ai} editor={editor} />}
      {ai.bar && !idle && createPortal(<AiReviewBar ai={ai} />, ai.bar)}
    </>
  );
}

/** The actions on the selected text, floating next to it. */
function AiSelectionBar({ ai, editor }: { ai: AiWriting; editor: Editor }) {
  const [element] = useState(() => {
    const created = document.createElement("div");
    // Above the composer and the notices.
    created.className = "z-[60]";
    // Out of the flow from the start: it is measured before it is first placed.
    created.style.position = "fixed";
    created.style.width = "max-content";
    created.style.visibility = "hidden";
    return created;
  });
  const [asking, setAsking] = useState(false);
  const askingRef = useRef(asking);
  askingRef.current = asking;

  useEffect(() => {
    if (editor.isDestroyed) return;
    // On top of the page, not inside the text: there the scrolling area would
    // cut it, and with the first line selected the only place left would be
    // over the line below. It holds nothing but the bar, because the plugin
    // hides the bar when the focus goes anywhere outside its parent.
    const layer = document.createElement("div");
    document.body.appendChild(layer);
    // Being outside, it has to be moved whenever anything scrolls under it.
    const onScroll = () => {
      if (element.isConnected && !editor.isDestroyed) {
        editor.view.dispatch(editor.state.tr.setMeta(selectionBarKey, "updatePosition"));
      }
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    editor.registerPlugin(
      BubbleMenuPlugin({
        pluginKey: selectionBarKey,
        editor,
        element,
        updateDelay: 150,
        shouldShow: ({ view }) =>
          // While the user types in "Come vuoi cambiarlo?" the focus is in the bar, not in the editor.
          (view.hasFocus() || element.contains(document.activeElement)) && isRewritableSelection(editor),
        appendTo: layer,
        getReferencedVirtualElement: () => {
          const { from, to } = editor.state.selection;
          const rect = posToDOMRect(editor.view, from, to);
          // With the text as its context the bar can tell when the selection has scrolled out of sight.
          return { getBoundingClientRect: () => rect, getClientRects: () => [rect], contextElement: editor.view.dom };
        },
        options: {
          strategy: "fixed",
          placement: "top-start",
          offset: 8,
          hide: true,
          onHide: () => {
            if (askingRef.current) setAsking(false);
          },
        },
      }),
    );
    return () => {
      if (!editor.isDestroyed) editor.unregisterPlugin(selectionBarKey);
      document.removeEventListener("scroll", onScroll, { capture: true });
      layer.remove();
    };
  }, [editor, element]);

  /** The bar has changed size: it is placed again next to the selection. */
  const reposition = () => {
    requestAnimationFrame(() => {
      if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(selectionBarKey, "updatePosition"));
    });
  };

  const closeAsk = () => {
    setAsking(false);
    reposition();
    if (!editor.isDestroyed) editor.view.focus();
  };

  return createPortal(
    <div
      className="flex items-center gap-1 px-1.5 py-1 rounded-md border border-border-primary bg-bg-primary backdrop-blur-md shadow-lg glass-modal max-w-[min(36rem,90vw)]"
      data-testid="ai-selection-bar"
      data-ai-writing-ui=""
    >
      <span className="text-accent text-xs px-0.5" aria-hidden="true">
        ✦
      </span>
      {asking ? (
        <AiPromptInput
          placeholder="Come vuoi cambiarlo?"
          submitLabel="Applica"
          autoFocus
          onSubmit={(instruction) => {
            setAsking(false);
            ai.run({ kind: "rewrite", action: "custom", instruction, scope: "selection" });
          }}
          onCancel={closeAsk}
        />
      ) : (
        <AiActionButtons
          onRewrite={(action) => ai.run({ kind: "rewrite", action, scope: "selection" })}
          onTranslate={(lang) => ai.run({ kind: "translate", lang, scope: "selection" })}
          onAsk={() => {
            setAsking(true);
            reposition();
          }}
          onLayout={reposition}
        />
      )}
    </div>,
    element,
  );
}

const BAR_BUTTON =
  "px-1.5 py-0.5 text-xs rounded border border-border-primary bg-bg-primary text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors disabled:opacity-40 disabled:hover:bg-bg-primary";

function keepSelection(event: React.MouseEvent) {
  event.preventDefault();
}

/** Tieni · Annulla · Riprova, under the text a model is writing or has written. */
function AiReviewBar({ ai }: { ai: AiWriting }) {
  const { phase, waiting, restarted, error, note, request } = ai.state;

  if (phase === "error") {
    return (
      <div
        className="not-prose my-1 flex items-center gap-2 flex-wrap px-2 py-1 rounded border border-danger/30 bg-danger/5 select-none"
        data-testid="ai-review-bar"
      >
        <span role="alert" className="text-xs text-danger flex-1 min-w-[8rem]">
          {error}
        </span>
        {request && (
          <button type="button" onMouseDown={keepSelection} onClick={ai.retry} className={BAR_BUTTON}>
            Riprova
          </button>
        )}
        <button type="button" onMouseDown={keepSelection} onClick={ai.keep} className={BAR_BUTTON}>
          Chiudi
        </button>
      </div>
    );
  }

  const working = phase === "working";
  const status = !working
    ? null
    : restarted && waiting
      ? "Riprovo con un altro modello…"
      : waiting
        ? request?.kind === "translate"
          ? "Traduco…"
          : "Sto pensando…"
        : "Sto scrivendo…";

  return (
    <div
      className="not-prose my-1 flex items-center gap-1.5 flex-wrap px-2 py-1 rounded border border-accent/20 bg-accent/5 select-none"
      data-testid="ai-review-bar"
    >
      <AiMark />
      {status && (
        <span className="text-xs text-text-tertiary animate-pulse" role="status">
          {status}
        </span>
      )}
      <button
        type="button"
        onMouseDown={keepSelection}
        onClick={ai.keep}
        disabled={working}
        className={BAR_BUTTON}
        title="Tieni il nuovo testo"
      >
        Tieni
      </button>
      <button
        type="button"
        onMouseDown={keepSelection}
        onClick={working ? ai.stop : ai.discard}
        className={BAR_BUTTON}
        title={working ? "Interrompi e rimetti il testo di prima (Esc)" : "Rimetti il testo di prima (Esc)"}
      >
        Annulla
      </button>
      <button
        type="button"
        onMouseDown={keepSelection}
        onClick={ai.retry}
        disabled={working}
        className={BAR_BUTTON}
        title="Rifallo da capo"
      >
        Riprova
      </button>
      {note && <span className="text-[0.6875rem] text-text-tertiary">{note}</span>}
    </div>
  );
}
