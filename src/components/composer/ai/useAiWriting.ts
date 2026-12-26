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
  /**
   * The message answers a conversation: a reply, or a reply taken up again
   * from the drafts folder (which the composer opens as a new message).
   */
  replying: boolean;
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

/**
 * Whether a key was pressed on the text (the bar under the AI text is drawn
 * inside it) or with the focus nowhere. A key pressed anywhere else (a
 * prompt, a recipient box, a dialog or a menu open over the editor) is not
 * about the text.
 */
function isOnText(target: EventTarget | null, editor: Editor): boolean {
  if (!(target instanceof Element)) return true;
  if (target === document.body || target === document.documentElement) return true;
  return editor.view.dom.contains(target);
}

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

  // Only the answer is kept in the state, and only when it changes: a key
  // pressed in the editor, or a piece of text arriving, draws nothing again.
  const [hasOwnText, setHasOwnText] = useState(false);
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    let seen = editor.state.doc;
    let known: boolean | null = null;
    const read = () => {
      const written = findOwnText(editor.state.doc).text !== null;
      if (written === known) return;
      known = written;
      setHasOwnText(written);
    };
    // The document itself is compared, not the transaction: it can also be
    // replaced whole, when the composer opens on another message.
    const onTransaction = () => {
      if (editor.state.doc === seen) return;
      seen = editor.state.doc;
      read();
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

  // While the AI's bar is under the text, Escape is the bar's: it stops the
  // job that is writing, takes back the text just written (as "Annulla"
  // does) and closes the notice of a failed job. Without this the same key
  // would close the composer, or empty the reply box with the text in it.
  // A job that is writing is stopped wherever the key is pressed; text
  // already written is taken back only by a key pressed on it: Escape in a
  // dialog or a menu closes that, as it always does.
  const phase = state.phase;
  useEffect(() => {
    if (phase === "idle" || !engine || !editor) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || editor.isDestroyed) return;
      if (phase !== "working" && !isOnText(event.target, editor)) return;
      event.preventDefault();
      event.stopPropagation();
      if (phase === "working") engine.stop();
      else if (phase === "review") engine.discard();
      else engine.keep();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [phase, engine, editor]);

  // --- What the message answers ---------------------------------------------

  const { mode, thread, messages } = options;
  const threadKey = thread ? `${thread.accountId}\n${thread.threadId}` : messages ? "messages" : null;

  // A reply taken up again from the drafts folder is opened as a new message
  // in its conversation: it is a reply all the same.
  const [draftOfReply, setDraftOfReply] = useState(false);
  useEffect(() => {
    if (!available || !engine || mode !== "new" || threadKey === null) {
      setDraftOfReply(false);
      return;
    }
    let current = true;
    engine.conversation(optionsRef.current).then(
      (conversation) => {
        if (current) setDraftOfReply(conversation.kind === "reply");
      },
      () => {
        if (current) setDraftOfReply(false);
      },
    );
    return () => {
      current = false;
    };
  }, [available, engine, mode, threadKey]);
  const replying = mode === "reply" || mode === "replyAll" || (mode === "new" && draftOfReply);

  // --- "Traduci la risposta in …" -----------------------------------------

  const [offer, setOffer] = useState<{ key: string; lang: string } | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const canOffer = available && threadKey !== null && replying;

  // The reply's language is looked at a moment after the last change to the
  // document. The changes are followed here, not through the state: typing
  // draws nothing again.
  useEffect(() => {
    if (!canOffer || !editor || !engine || threadKey === null) {
      setOffer(null);
      return;
    }
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let latest = 0;
    let seen = editor.state.doc;

    const look = () => {
      if (editor.isDestroyed) return;
      const id = ++latest;
      const { doc } = editor.state;
      const own = findOwnText(doc).text;
      const ownText = own ? rangeToPlainText(doc, own) : "";
      if (ownText.length < MIN_OFFER_TEXT) {
        setOffer(null);
        return;
      }
      const context = optionsRef.current;
      Promise.all([engine.conversation(context), import("./translateOffer")])
        .then(([conversation, { findTranslateOffer }]) => {
          if (!current || id !== latest) return;
          const lang = findTranslateOffer({
            mode: conversation.kind === "reply" && context.mode === "new" ? "reply" : context.mode,
            messages: conversation.messages,
            ownAddresses: context.ownAddresses ?? [],
            ownText,
          });
          setOffer((previous) => {
            if (!lang) return null;
            return previous && previous.key === threadKey && previous.lang === lang ? previous : { key: threadKey, lang };
          });
        })
        .catch(() => {
          if (current && id === latest) setOffer(null);
        });
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(look, OFFER_DELAY_MS);
    };
    const onTransaction = () => {
      if (editor.state.doc === seen) return;
      seen = editor.state.doc;
      schedule();
    };

    schedule();
    editor.on("transaction", onTransaction);
    return () => {
      current = false;
      clearTimeout(timer);
      editor.off("transaction", onTransaction);
    };
  }, [canOffer, editor, engine, threadKey]);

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
      replying,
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
      replying,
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
