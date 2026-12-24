import { useCallback, useEffect, useRef, useState } from "react";
import type { DbMessage } from "@/services/db/messages";
import { aiErrorMessage } from "@/services/ai/errors";
import { COMMON_TRANSLATION_TARGETS } from "@/services/ai/languageNames";
import type { DetectedLanguage, TranslationPrefMode, TranslationPrefs } from "@/services/ai/translation";
import type { AiServedBy } from "@/stores/aiStatusStore";
import { IDLE_TRANSLATION, translationStateKey, useTranslationStore } from "@/stores/translationStore";
import { useAiFeature } from "./useAiFeature";

type TranslationService = typeof import("@/services/ai/translation");

let servicePromise: Promise<TranslationService> | null = null;

/** The service brings the language detector with it: loaded only when a message can use it. */
function loadService(): Promise<TranslationService> {
  servicePromise ??= import("@/services/ai/translation").catch((err: unknown) => {
    // A failed download is tried again the next time.
    servicePromise = null;
    throw err;
  });
  return servicePromise;
}

/** Asks the message with this id to translate itself: `detail: { messageId, accountId? }`. */
export const TRANSLATE_MESSAGE_EVENT = "velo-translate-message";

export type TranslationBannerView =
  | { kind: "offer"; sourceLang: string; targetLang: string }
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
      /** The translated subject, when it differs from the original. */
      subject: string | null;
    }
  | { kind: "error"; message: string };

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
  const usable = useAiFeature("translation");
  const key = translationStateKey(message.account_id, message.id);
  const state = useTranslationStore((s) => s.byMessage[key]) ?? IDLE_TRANSLATION;
  const update = useTranslationStore((s) => s.update);

  const [service, setService] = useState<TranslationService | null>(null);
  const [prefs, setPrefs] = useState<TranslationPrefs | null>(null);
  const [detected, setDetected] = useState<DetectedLanguage | null>(null);
  const [openRequest, setOpenRequest] = useState(0);
  const controllerRef = useRef<AbortController | null>(null);
  const messageRef = useRef(message);
  messageRef.current = message;

  const wanted = usable && expanded;

  useEffect(() => {
    if (!wanted) return;
    let current = true;
    let stopListening = () => {};
    loadService()
      .then((loaded) => {
        if (!current) return;
        setService(() => loaded);
        const readPrefs = () => {
          loaded
            .getTranslationPrefs()
            .then((value) => {
              if (current) setPrefs(value);
            })
            .catch(() => {});
        };
        readPrefs();
        stopListening = loaded.onTranslationPrefsChanged(readPrefs);
      })
      .catch(() => {});
    return () => {
      current = false;
      stopListening();
    };
  }, [wanted]);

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

  const translate = useCallback(
    (targetLang?: string) => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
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
          const target = targetLang ?? (await loaded.getTranslationPrefs()).target;
          if (controller.signal.aborted) return;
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
              signal: controller.signal,
              onProgress: (done, total) => {
                if (!controller.signal.aborted) update(key, { progress: { done, total } });
              },
            },
          );
          if (controller.signal.aborted) return;
          controllerRef.current = null;
          update(key, { status: "done", result, progress: null });
        } catch (err) {
          if (controller.signal.aborted) return;
          controllerRef.current = null;
          update(key, { status: "error", error: aiErrorMessage(err), progress: null });
        }
      })();
    },
    [key, update],
  );

  const cancel = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    update(key, { status: "idle", progress: null, autoOff: true });
  }, [key, update]);

  // Leaving the message stops a translation that is still running.
  useEffect(
    () => () => {
      if (!controllerRef.current) return;
      controllerRef.current.abort();
      controllerRef.current = null;
      useTranslationStore.getState().update(key, { status: "idle", progress: null });
    },
    [key],
  );

  const sourceLang =
    service && prefs && detected && detected.lang !== prefs.target && detected.confidence >= service.MIN_OFFER_CONFIDENCE
      ? detected.lang
      : null;
  const pref: TranslationPrefMode =
    sourceLang && prefs
      ? prefs.always.includes(sourceLang)
        ? "always"
        : prefs.never.includes(sourceLang)
          ? "never"
          : "ask"
      : "ask";

  // Languages the user always wants translated start by themselves.
  const defaultTarget = prefs?.target ?? null;
  useEffect(() => {
    if (!wanted || !sourceLang || !defaultTarget || pref !== "always") return;
    if (state.status !== "idle" || state.autoOff || state.dismissed) return;
    translate(defaultTarget);
  }, [wanted, sourceLang, defaultTarget, pref, state.status, state.autoOff, state.dismissed, translate]);

  // "Traduci messaggio" in the message menu.
  useEffect(() => {
    if (!usable) return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ messageId?: string; accountId?: string | null } | undefined>).detail;
      if (!detail || detail.messageId !== message.id) return;
      if (detail.accountId && detail.accountId !== message.account_id) return;
      setOpenRequest((count) => count + 1);
      const current = useTranslationStore.getState().byMessage[key];
      if (current?.status === "translating") return;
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
        subject: subject && subject !== message.subject?.trim() ? subject : null,
      };
    } else if (sourceLang && defaultTarget && pref !== "never" && !state.dismissed) {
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
    retry: () => translate(state.targetLang ?? undefined),
    toggleOriginal: () => update(key, { showOriginal: !state.showOriginal }),
    dismiss: () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
      update(key, { status: "idle", progress: null, error: null, result: null, showOriginal: false, dismissed: true });
    },
    setPref: (mode) => {
      if (!sourceLang) return;
      if (mode === "never") {
        // The translation on screen goes away with the offer, without waiting for the setting to be saved.
        controllerRef.current?.abort();
        controllerRef.current = null;
        update(key, { status: "idle", progress: null, error: null, result: null, showOriginal: false, dismissed: true });
      } else if (mode === "always" && state.autoOff) {
        update(key, { autoOff: false });
      }
      void loadService()
        .then((loaded) => loaded.setTranslationPref(sourceLang, mode))
        .catch((err) => console.warn("[translation] Could not save the preference:", err instanceof Error ? err.name : "error"));
    },
  };
}
