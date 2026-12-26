import { useCallback, useEffect, useRef, useState } from "react";
import type { DbMessage } from "@/services/db/messages";
import { AiError, aiErrorMessage } from "@/services/ai/errors";
import { AUTOMATIC_DWELL_MS } from "@/services/ai/dwell";
import { COMMON_TRANSLATION_TARGETS } from "@/services/ai/languageNames";
import type { DetectedLanguage } from "@/services/ai/translation";
import {
  getTranslationPrefs,
  setTranslationPref,
  type TranslationPrefMode,
} from "@/services/ai/translationPrefs";
import type { AiServedBy } from "@/stores/aiStatusStore";
import {
  IDLE_TRANSLATION,
  keepTranslationState,
  translationStateKey,
  useTranslationStore,
} from "@/stores/translationStore";
import { refreshTranslationUsable, useTranslationPrefs, useTranslationUsable } from "./translationShared";

type TranslationService = typeof import("@/services/ai/translation");

let servicePromise: Promise<TranslationService> | null = null;
let loadedService: TranslationService | null = null;

/** The service brings the language detector with it: loaded only when a message can use it. */
function loadService(): Promise<TranslationService> {
  servicePromise ??= import("@/services/ai/translation").then(
    (service) => {
      loadedService = service;
      return service;
    },
    (err: unknown) => {
      // A failed download is tried again the next time.
      servicePromise = null;
      throw err;
    },
  );
  return servicePromise;
}

/**
 * A translation at work, by message. It belongs to the message, not to the
 * view that started it: the view can go away (another thread is opened) and
 * come back while it runs.
 */
interface Run {
  controller: AbortController;
  /** Nobody is looking at the message any more: finish the request under way, then stop. */
  leaving: boolean;
}
const runs = new Map<string, Run>();

/** For tests: stops and forgets every translation at work. */
export function resetMessageTranslationRuns(): void {
  for (const run of runs.values()) run.controller.abort();
  runs.clear();
}

/** Asks the message with this id to translate itself: `detail: { messageId, accountId? }`. */
export const TRANSLATE_MESSAGE_EVENT = "velo-translate-message";

export type TranslationBannerView =
  | {
      kind: "offer";
      /** Null when the message is in another language but which one cannot be told. */
      sourceLang: string | null;
      targetLang: string;
    }
  | { kind: "translating"; progress: { done: number; total: number } | null }
  | {
      kind: "done";
      /** Null when the language of the message could not be told. */
      sourceLang: string | null;
      targetLang: string;
      /** False when the user picked another language than their usual one. */
      targetIsDefault: boolean;
      showingOriginal: boolean;
      servedBy: AiServedBy | null;
      /** Pieces the model did not translate. */
      untranslated: number;
      /** Why the translation ended before its time, as a sentence for the user; null when it did not. */
      stopped: string | null;
      /** The translated subject, when it differs from the original. */
      subject: string | null;
    }
  | { kind: "error"; message: string }
  /** The user has just chosen never to translate this language: said once, with a way back. */
  | { kind: "silenced"; sourceLang: string };

export interface MessageTranslationView {
  /** What the banner above the body shows, or null for no banner. */
  view: TranslationBannerView | null;
  /** What the user chose for the language of this message. */
  pref: TranslationPrefMode;
  /** Languages offered under "Traduci in…". */
  otherTargets: string[];
  /** The body to show: the translation while it is on, otherwise the original. */
  html: string | null;
  text: string | null;
  /** Goes up each time the message is asked to translate itself from outside (it must be opened). */
  openRequest: number;
  translate: (targetLang?: string) => void;
  cancel: () => void;
  retry: () => void;
  toggleOriginal: () => void;
  dismiss: () => void;
  setPref: (mode: TranslationPrefMode) => void;
}

/**
 * Translation of one message in the reader. The message itself is never
 * changed: reply, forward, print and export keep reading the original.
 */
export function useMessageTranslation(message: DbMessage, expanded: boolean): MessageTranslationView {
  const usable = useTranslationUsable();
  const wanted = usable && expanded;
  const prefs = useTranslationPrefs(wanted);
  const key = translationStateKey(message.account_id, message.id);
  const stored = useTranslationStore((s) => s.byMessage[key]) ?? IDLE_TRANSLATION;
  const update = useTranslationStore((s) => s.update);
  // "Translating" with nothing at work is a leftover: the message is simply not translated.
  const state = stored.status === "translating" && !runs.has(key) ? { ...stored, status: "idle" as const } : stored;

  const [service, setService] = useState<TranslationService | null>(() => loadedService);
  const [detected, setDetected] = useState<DetectedLanguage | null>(null);
  const [openRequest, setOpenRequest] = useState(0);
  /** The language the user has just asked never to translate, from this message. */
  const [silenced, setSilenced] = useState<string | null>(null);
  /** A translation starts by itself once for each time the message is shown, never in a loop. */
  const autoStarted = useRef(false);
  const messageRef = useRef(message);
  messageRef.current = message;

  useEffect(() => {
    if (!wanted || service) return;
    let current = true;
    loadService()
      .then((loaded) => {
        if (current) setService(() => loaded);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [wanted, service]);

  useEffect(() => {
    if (!wanted || !service) return;
    setDetected(
      service.detectMessageLanguage({
        subject: message.subject,
        bodyHtml: message.body_html,
        bodyText: message.body_text,
      }),
    );
  }, [wanted, service, message.subject, message.body_html, message.body_text]);

  // While the message is on screen its state is kept, and a translation of it goes on to the end.
  useEffect(() => {
    const release = keepTranslationState(key);
    autoStarted.current = false;
    setSilenced(null);
    const running = runs.get(key);
    if (running) running.leaving = false;
    return () => {
      release();
      // The request under way has been paid for: it is left to finish and its result is saved.
      const left = runs.get(key);
      if (left) left.leaving = true;
    };
  }, [key]);

  const start = useCallback(
    (targetLang: string | undefined, how: { retry?: boolean; automatic?: boolean } = {}) => {
      runs.get(key)?.controller.abort();
      const run: Run = { controller: new AbortController(), leaving: false };
      const { signal } = run.controller;
      runs.set(key, run);
      update(key, {
        status: "translating",
        progress: null,
        error: null,
        result: null,
        showOriginal: false,
        dismissed: false,
        ...(targetLang ? { targetLang } : {}),
      });

      void (async () => {
        try {
          const loaded = await loadService();
          const target = targetLang ?? (await getTranslationPrefs()).target;
          if (signal.aborted) return;
          update(key, { targetLang: target });
          const current = messageRef.current;
          const result = await loaded.translateMessage(
            {
              accountId: current.account_id,
              threadId: current.thread_id,
              id: current.id,
              subject: current.subject,
              bodyHtml: current.body_html,
              bodyText: current.body_text,
            },
            target,
            {
              signal,
              retry: how.retry === true,
              automatic: how.automatic === true,
              // A message only passed through is not sent: by the end of the wait the reader has moved on.
              ...(how.automatic
                ? { beforeAsking: () => new Promise<void>((resolve) => setTimeout(resolve, AUTOMATIC_DWELL_MS)) }
                : {}),
              shouldContinue: () => !run.leaving,
              onProgress: (done, total) => {
                if (!signal.aborted) update(key, { progress: { done, total } });
              },
            },
          );
          if (signal.aborted) return;
          update(key, { status: "done", result, progress: null });
        } catch (err) {
          // Whoever stopped it has already said what the message shows now.
          if (signal.aborted) return;
          const code = err instanceof AiError ? err.code : null;
          // Stopped because nobody was looking, because translation has been switched off meanwhile, or, for a
          // translation nobody asked for, at the day's limit: the offer to translate says all there is to say.
          const quiet =
            code === "ABORTED" ||
            (how.automatic === true && code === "DAILY_LIMIT") ||
            (code === "NOT_CONFIGURED" && !(await refreshTranslationUsable()));
          if (signal.aborted) return;
          update(
            key,
            quiet ? { status: "idle", progress: null } : { status: "error", error: aiErrorMessage(err), progress: null },
          );
        } finally {
          if (runs.get(key) === run) runs.delete(key);
        }
      })();
    },
    [key, update],
  );

  const translate = useCallback((targetLang?: string) => start(targetLang), [start]);

  /** Stops the translation of this message at once. */
  const stop = useCallback(() => {
    const run = runs.get(key);
    if (!run) return false;
    run.controller.abort();
    runs.delete(key);
    return true;
  }, [key]);

  const cancel = useCallback(() => {
    stop();
    update(key, { status: "idle", progress: null, autoOff: true });
  }, [key, stop, update]);

  // Translation switched off (here, or in another window): nothing more is sent.
  useEffect(() => {
    if (usable) return;
    if (stop()) update(key, { status: "idle", progress: null });
  }, [usable, key, stop, update]);

  const defaultTarget = prefs?.target ?? null;
  const advice = service && detected && defaultTarget ? service.translationAdvice(detected, defaultTarget) : null;
  const sourceLang = advice?.sourceLang ?? null;
  const pref: TranslationPrefMode =
    sourceLang && prefs
      ? prefs.always.includes(sourceLang)
        ? "always"
        : prefs.never.includes(sourceLang)
          ? "never"
          : "ask"
      : "ask";

  // Languages the user always wants translated start by themselves.
  const auto = advice?.auto === true && pref === "always";
  useEffect(() => {
    if (!wanted || !auto || !defaultTarget || autoStarted.current) return;
    if (state.status !== "idle" || state.autoOff || state.dismissed) return;
    autoStarted.current = true;
    start(defaultTarget, { automatic: true });
  }, [wanted, auto, defaultTarget, state.status, state.autoOff, state.dismissed, start]);

  // "Traduci messaggio" in the message menu.
  useEffect(() => {
    if (!usable) return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ messageId?: string; accountId?: string | null } | undefined>).detail;
      if (!detail || detail.messageId !== message.id) return;
      if (detail.accountId && detail.accountId !== message.account_id) return;
      setOpenRequest((count) => count + 1);
      setSilenced(null);
      const current = useTranslationStore.getState().byMessage[key];
      if (current?.status === "translating" && runs.has(key)) return;
      if (current?.status === "done" && current.result) {
        update(key, { showOriginal: false });
        return;
      }
      translate();
    };
    window.addEventListener(TRANSLATE_MESSAGE_EVENT, handler);
    return () => window.removeEventListener(TRANSLATE_MESSAGE_EVENT, handler);
  }, [usable, key, message.id, message.account_id, translate, update]);

  let view: TranslationBannerView | null = null;
  if (wanted) {
    if (state.status === "translating") {
      view = { kind: "translating", progress: state.progress };
    } else if (state.status === "error") {
      view = { kind: "error", message: state.error ?? "Traduzione non riuscita." };
    } else if (state.status === "done" && state.result) {
      const targetLang = state.targetLang ?? defaultTarget ?? "it";
      const subject = state.result.subject?.trim();
      view = {
        kind: "done",
        sourceLang: sourceLang && sourceLang !== targetLang ? sourceLang : null,
        targetLang,
        targetIsDefault: defaultTarget === null || targetLang === defaultTarget,
        showingOriginal: state.showOriginal,
        servedBy: state.result.servedBy,
        untranslated: state.result.untranslated,
        stopped: state.result.stopped ?? null,
        subject: subject && subject !== message.subject?.trim() ? subject : null,
      };
    } else if (silenced) {
      view = { kind: "silenced", sourceLang: silenced };
    } else if (advice?.offer && defaultTarget && pref !== "never" && !state.dismissed) {
      view = { kind: "offer", sourceLang, targetLang: defaultTarget };
    }
  }

  const showTranslation = view?.kind === "done" && !view.showingOriginal && state.result !== null;
  const currentTarget = view?.kind === "done" ? view.targetLang : defaultTarget;

  return {
    view,
    pref,
    otherTargets: COMMON_TRANSLATION_TARGETS.filter((lang) => lang !== sourceLang && lang !== currentTarget),
    html: showTranslation ? (state.result?.bodyHtml ?? message.body_html) : message.body_html,
    text: showTranslation ? (state.result?.bodyText ?? message.body_text) : message.body_text,
    openRequest,
    translate,
    cancel,
    // Only what is still missing is asked for again.
    retry: () => start(state.targetLang ?? undefined, { retry: true }),
    toggleOriginal: () => update(key, { showOriginal: !state.showOriginal }),
    dismiss: () => {
      stop();
      setSilenced(null);
      update(key, { status: "idle", progress: null, error: null, result: null, showOriginal: false, dismissed: true });
    },
    setPref: (mode) => {
      // Taking "never" back works on the language it was just set for.
      const lang = silenced && mode !== "never" ? silenced : sourceLang;
      if (!lang) return;
      if (mode === "never") {
        // The translation on screen goes away with the offer, without waiting for the setting to be saved.
        stop();
        update(key, { status: "idle", progress: null, error: null, result: null, showOriginal: false });
        setSilenced(lang);
      } else {
        setSilenced(null);
        if (mode === "always" && state.autoOff) update(key, { autoOff: false });
      }
      void setTranslationPref(lang, mode).catch((err) =>
        console.warn("[translation] Could not save the preference:", err instanceof Error ? err.name : "error"),
      );
    },
  };
}
