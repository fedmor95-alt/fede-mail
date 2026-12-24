import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Editor } from "@tiptap/core";
import { useAiFeature } from "@/hooks/useAiFeature";
import {
  AiWritingEngine,
  type AiWritingContext,
  type AiWritingRequest,
  type AiWritingServices,
  type AiWritingState,
} from "./engine";
import { findOwnText, rangeToPlainText } from "./scope";

/**
 * Writing with AI in one editor: the composer and the reply box under a
 * conversation both use it, each on its own editor, and it runs one job at a
 * time.
 */

export interface AiWritingOptions extends AiWritingContext {
  /** False while the editor is taken by something else (an automatic draft being written). */
  enabled?: boolean;
  /** For tests: the calls a job makes. */
  services?: Partial<AiWritingServices>;
}

export interface AiWriting {
  /** The feature is on, an account can serve it and the editor is ready. */
  available: boolean;
  state: AiWritingState;
  /** A job is writing: the document must not be sent or saved as it is. */
  busy: boolean;
  /** The user has written something (the quoted message and the signature do not count). */
  hasOwnText: boolean;
  mode: AiWritingContext["mode"];
  /** The row above the editor: "Cosa vuoi dire?" on an empty message, the actions on a written one. */
  rowOpen: boolean;
  openRow: () => void;
  closeRow: () => void;
  toggleRow: () => void;
  run: (request: AiWritingRequest) => void;
  keep: () => void;
  discard: () => void;
  retry: () => void;
  stop: () => void;
  /** Call before sending, saving elsewhere or closing: stops a job and puts its original text back. */
  settle: () => void;
  /** The language to offer "Traduci la risposta in …" for, or null. */
  translateOffer: string | null;
  acceptTranslateOffer: () => void;
  dismissTranslateOffer: () => void;
  /** The element under the AI text the bar is drawn in. */
  bar: HTMLElement | null;
}

const IDLE_STATE: AiWritingState = {
  phase: "idle",
  request: null,
  waiting: false,
  restarted: false,
  error: null,
  note: null,
};

const noSubscription = () => () => {};
const idleState = () => IDLE_STATE;

/** How long after the last keystroke the reply's language is looked at. */
const OFFER_DELAY_MS = 700;
/** Shorter than this, a text has no language anyone could tell. */
const MIN_OFFER_TEXT = 40;

export function useAiWriting(editor: Editor | null, options: AiWritingOptions): AiWriting {
  const usable = useAiFeature("inline_writing");
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [engine, setEngine] = useState<AiWritingEngine | null>(null);
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const created = new AiWritingEngine(editor, {
      getContext: () => optionsRef.current,
      services: optionsRef.current.services,
    });
    setEngine(created);
    return () => {
      created.destroy();
      setEngine(null);
    };
  }, [editor]);

  const state = useSyncExternalStore(engine?.subscribe ?? noSubscription, engine?.getState ?? idleState);
  const available = usable && engine !== null && options.enabled !== false;
  const busy = state.phase === "working";

  // --- What the user has written ------------------------------------------

  const [hasOwnText, setHasOwnText] = useState(false);
  /** Goes up whenever the document changes: what depends on the text looks again. */
  const [docVersion, setDocVersion] = useState(0);
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    let seen = editor.state.doc;
    const read = () => setHasOwnText(findOwnText(editor.state.doc).text !== null);
    // The document itself is compared, not the transaction: it can also be
    // replaced whole, when the composer opens on another message.
    const onTransaction = () => {
      if (editor.state.doc === seen) return;
      seen = editor.state.doc;
      read();
      setDocVersion((version) => version + 1);
    };
    read();
    editor.on("transaction", onTransaction);
    return () => {
      editor.off("transaction", onTransaction);
    };
  }, [editor]);

  // --- The row above the editor -------------------------------------------

  const [rowOpen, setRowOpen] = useState(false);
  const openRow = useCallback(() => setRowOpen(true), []);
  const closeRow = useCallback(() => setRowOpen(false), []);
  const toggleRow = useCallback(() => setRowOpen((open) => !open), []);

  useEffect(() => {
    if (!available) setRowOpen(false);
  }, [available]);

  const availableRef = useRef(available);
  availableRef.current = available;
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const storage = editor.storage.aiWriting;
    const onShortcut = () => {
      if (!availableRef.current) return false;
      setRowOpen(true);
      return true;
    };
    storage.onShortcut = onShortcut;
    return () => {
      if (!editor.isDestroyed && storage.onShortcut === onShortcut) storage.onShortcut = null;
    };
  }, [editor]);

  // --- The job -------------------------------------------------------------

  const run = useCallback(
    (request: AiWritingRequest) => {
      if (!availableRef.current) return;
      setRowOpen(false);
      if (request.kind === "translate") setOffer(null);
      engine?.run(request);
      // Asked from the row or from a prompt, the focus was outside the text:
      // back in it, the keyboard (undo, typing on) works on what was written.
      if (editor && !editor.isDestroyed && !editor.view.hasFocus()) editor.view.focus();
    },
    [engine, editor],
  );
  const keep = useCallback(() => engine?.keep(), [engine]);
  const discard = useCallback(() => engine?.discard(), [engine]);
  const retry = useCallback(() => engine?.retry(), [engine]);
  const stop = useCallback(() => engine?.stop(), [engine]);
  const settle = useCallback(() => engine?.settle(), [engine]);

  // An automatic draft takes the editor over: nothing of ours stays in its way.
  useEffect(() => {
    if (options.enabled === false) engine?.settle();
  }, [engine, options.enabled]);

  // Escape stops the job that is writing, and nothing else: without this the
  // same key would close the composer, or empty the reply box.
  useEffect(() => {
    if (!busy || !engine) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      engine.stop();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [busy, engine]);

  // --- "Traduci la risposta in …" -----------------------------------------

  const { mode, thread, messages } = options;
  const threadKey = thread ? `${thread.accountId}\n${thread.threadId}` : messages ? "messages" : null;
  const [offer, setOffer] = useState<{ key: string; lang: string } | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const canOffer = available && threadKey !== null && (mode === "reply" || mode === "replyAll");

  useEffect(() => {
    if (!canOffer || !editor || !engine || threadKey === null) {
      setOffer(null);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      if (editor.isDestroyed) return;
      const { doc } = editor.state;
      const own = findOwnText(doc).text;
      const ownText = own ? rangeToPlainText(doc, own) : "";
      if (ownText.length < MIN_OFFER_TEXT) {
        setOffer(null);
        return;
      }
      const context = optionsRef.current;
      Promise.all([engine.loadThread(context), import("./translateOffer")])
        .then(([threadMessages, { findTranslateOffer }]) => {
          if (!current) return;
          const lang = findTranslateOffer({
            mode: context.mode,
            messages: threadMessages,
            ownAddresses: context.ownAddresses ?? [],
            ownText,
          });
          setOffer(lang ? { key: threadKey, lang } : null);
        })
        .catch(() => {
          if (current) setOffer(null);
        });
    }, OFFER_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [canOffer, editor, engine, threadKey, docVersion]);

  // A new conversation (or a composer opened again) is asked afresh.
  useEffect(() => {
    if (threadKey === null) setDismissed(null);
  }, [threadKey]);

  const translateOffer =
    canOffer && state.phase === "idle" && offer && offer.key === threadKey && dismissed !== threadKey ? offer.lang : null;

  const acceptTranslateOffer = useCallback(() => {
    if (offer) run({ kind: "translate", lang: offer.lang, scope: "own" });
  }, [offer, run]);
  const dismissTranslateOffer = useCallback(() => setDismissed(threadKey), [threadKey]);

  return useMemo(
    () => ({
      available,
      state,
      busy,
      hasOwnText,
      mode,
      rowOpen: available && rowOpen,
      openRow,
      closeRow,
      toggleRow,
      run,
      keep,
      discard,
      retry,
      stop,
      settle,
      translateOffer,
      acceptTranslateOffer,
      dismissTranslateOffer,
      bar: engine?.bar ?? null,
    }),
    [
      available,
      state,
      busy,
      hasOwnText,
      mode,
      rowOpen,
      openRow,
      closeRow,
      toggleRow,
      run,
      keep,
      discard,
      retry,
      stop,
      settle,
      translateOffer,
      acceptTranslateOffer,
      dismissTranslateOffer,
      engine,
    ],
  );
}
