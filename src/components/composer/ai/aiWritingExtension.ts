import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { AI_WRITING_SHORTCUT_KEYS } from "@/constants/shortcuts";

/**
 * The editor's side of writing with AI: where in the document the text being
 * written is, how it is shown, and the guard that keeps that stretch of the
 * document still while the text arrives.
 */

export type AiRangePhase = "working" | "review" | "error";

/** The stretch of the document an AI job is writing, or has just written. */
export interface AiRangeState {
  from: number;
  to: number;
  phase: AiRangePhase;
}

interface AiWritingMeta {
  range: AiRangeState | null;
}

export const aiWritingKey = new PluginKey<AiRangeState | null>("aiWriting");

/** The key Ctrl/Cmd is held with to open the AI row from inside the editor. */
export const AI_WRITING_SHORTCUT = "Mod-h";
/** The same keys as the shortcuts help and the buttons show them. */
export const AI_WRITING_SHORTCUT_LABEL = AI_WRITING_SHORTCUT_KEYS;

/** Marks a transaction as the AI engine's own, saying where the AI text is after it. */
export function setAiRange(tr: Transaction, range: AiRangeState | null): Transaction {
  const meta: AiWritingMeta = { range };
  return tr.setMeta(aiWritingKey, meta);
}

/**
 * Whether a transaction was made by the AI engine. The composer uses it to
 * tell text a model wrote from text the user typed.
 */
export function isAiWritingTransaction(tr: Transaction): boolean {
  return tr.getMeta(aiWritingKey) !== undefined;
}

/**
 * Whether a change made by the user reaches into the stretch a job is
 * writing. Its two ends count: text typed right where the AI text ends would
 * be taken for part of it.
 */
function touchesRange(tr: Transaction, range: { from: number; to: number }): boolean {
  let { from, to } = range;
  let touched = false;
  tr.steps.forEach((step, index) => {
    const map = tr.mapping.maps[index];
    if (!map) return;
    map.forEach((start, end) => {
      if (start <= to && end >= from) touched = true;
    });
    // A step that moves nothing (bold on a selection, for one) still says where it works.
    const span = step as unknown as { from?: unknown; to?: unknown };
    if (typeof span.from === "number" && typeof span.to === "number" && span.from < to && span.to > from) {
      touched = true;
    }
    from = map.map(from, -1);
    to = map.map(to, 1);
  });
  return touched;
}

/** After the top-level block that holds `pos`: the bar is drawn there, under the text. */
function barPosition(doc: PMNode, pos: number): number {
  const $pos = doc.resolve(Math.min(Math.max(pos, 0), doc.content.size));
  return $pos.depth === 0 ? $pos.pos : $pos.after(1);
}

export interface AiWritingStorage {
  /** The element the bar under the AI text is drawn in. Set by the engine. */
  bar: HTMLElement | null;
  /** Called when the shortcut is pressed. Returns false to let the key through. */
  onShortcut: (() => boolean) | null;
  /** Called when a change of the user's was refused because it reached into the text being written. */
  onBlocked: (() => void) | null;
}

declare module "@tiptap/core" {
  interface Storage {
    aiWriting: AiWritingStorage;
  }
}

export const AiWriting = Extension.create<Record<string, never>, AiWritingStorage>({
  name: "aiWriting",

  addStorage() {
    return { bar: null, onShortcut: null, onBlocked: null };
  },

  addKeyboardShortcuts() {
    return {
      [AI_WRITING_SHORTCUT]: () => this.storage.onShortcut?.() ?? false,
    };
  },

  addProseMirrorPlugins() {
    const storage = this.storage;
    return [
      new Plugin<AiRangeState | null>({
        key: aiWritingKey,
        state: {
          init: () => null,
          apply(tr, value) {
            const meta = tr.getMeta(aiWritingKey) as AiWritingMeta | undefined;
            if (meta) return meta.range;
            if (!value || !tr.docChanged) return value;
            // What is added right after the stretch (the editor's own empty
            // last paragraph, for one) is not part of it.
            const from = tr.mapping.map(value.from, -1);
            return { ...value, from, to: Math.max(from, tr.mapping.map(value.to, -1)) };
          },
        },
        // While text is arriving, the stretch it is written in changes only
        // by the engine's hand: a key pressed there would end up inside the
        // AI text, or be lost with it. Everywhere else the user goes on
        // writing. What other extensions append to a change passes with it.
        filterTransaction(tr, state) {
          if (!tr.docChanged || isAiWritingTransaction(tr) || tr.getMeta("appendedTransaction")) return true;
          const range = aiWritingKey.getState(state);
          if (range?.phase !== "working" || !touchesRange(tr, range)) return true;
          storage.onBlocked?.();
          return false;
        },
        props: {
          decorations(state) {
            const range = aiWritingKey.getState(state);
            if (!range) return null;
            const decorations: Decoration[] = [];
            if (range.phase !== "error" && range.to > range.from) {
              decorations.push(
                Decoration.inline(range.from, range.to, {
                  class: range.phase === "working" ? "bg-accent/10 rounded-sm opacity-70" : "bg-accent/10 rounded-sm",
                }),
              );
            }
            if (storage.bar) {
              decorations.push(
                Decoration.widget(barPosition(state.doc, range.to), storage.bar, {
                  key: "ai-writing-bar",
                  side: -1,
                  ignoreSelection: true,
                  stopEvent: () => true,
                }),
              );
            }
            return DecorationSet.create(state.doc, decorations);
          },
        },
      }),
    ];
  },
});
