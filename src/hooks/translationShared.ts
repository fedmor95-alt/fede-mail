import { useSyncExternalStore } from "react";
import { onAiConfigChanged } from "@/services/ai/configEvents";
import { isAiFeatureUsable, onAiFeaturesChanged } from "@/services/ai/features";
import { getTranslationPrefs, onTranslationPrefsChanged, type TranslationPrefs } from "@/services/ai/translationPrefs";

/**
 * What every message of a window needs to know about translation, read once
 * for all of them instead of once per message: whether the feature can be
 * used, and the user's preferences.
 *
 * Both are read again when something in this window changes them, and when
 * the window gets the focus back: a change made in another window (the
 * settings are in the main one, a thread can be open in its own) sends no
 * notice here.
 */

type Source = (listener: () => void) => () => void;

interface Shared<T> {
  subscribe: (listener: () => void) => () => void;
  get: () => T;
  /** Reads the value again and resolves with what it is now. */
  refresh: () => Promise<T>;
  reset: () => void;
}

function createShared<T>(options: {
  initial: T;
  load: () => Promise<T>;
  /** What the value becomes when it cannot be read; left out, it stays what it was. */
  onFailure?: T;
  same: (a: T, b: T) => boolean;
  sources: Source[];
}): Shared<T> {
  let value = options.initial;
  let loaded = false;
  let listening = false;
  let latest = 0;
  let pending: Promise<T> | null = null;
  const listeners = new Set<() => void>();

  const set = (next: T) => {
    if (options.same(value, next)) return;
    value = next;
    for (const listener of [...listeners]) listener();
  };

  const refresh = (): Promise<T> => {
    const mine = ++latest;
    const run = options.load().then(
      (next) => {
        if (mine === latest) {
          loaded = true;
          set(next);
        }
        return value;
      },
      () => {
        if (mine === latest && "onFailure" in options) set(options.onFailure as T);
        return value;
      },
    );
    pending = run;
    void run.then(() => {
      if (pending === run) pending = null;
    });
    return run;
  };

  const listen = () => {
    if (listening) return;
    listening = true;
    const again = () => void refresh();
    for (const source of options.sources) source(again);
    if (typeof window !== "undefined") window.addEventListener("focus", again);
  };

  return {
    subscribe(listener) {
      listen();
      listeners.add(listener);
      if (!loaded && !pending) void refresh();
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => value,
    refresh,
    reset() {
      latest++;
      pending = null;
      loaded = false;
      value = options.initial;
    },
  };
}

const usable = createShared<boolean>({
  initial: false,
  load: () => isAiFeatureUsable("translation"),
  onFailure: false,
  same: Object.is,
  sources: [onAiFeaturesChanged, onAiConfigChanged],
});

const prefs = createShared<TranslationPrefs | null>({
  initial: null,
  load: getTranslationPrefs,
  same: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  sources: [onTranslationPrefsChanged],
});

const never: Source = () => () => {};
const noPrefs = () => null;

/**
 * True when translation can be offered: its switch (and the master switch)
 * is on and an account can serve it. False until that is known. One check
 * per window, however many messages ask.
 */
export function useTranslationUsable(): boolean {
  return useSyncExternalStore(usable.subscribe, usable.get);
}

/** Checks again right now (the service said the feature is off) and resolves with the answer. */
export function refreshTranslationUsable(): Promise<boolean> {
  return usable.refresh();
}

/** The user's translation preferences, or null until they are read. Read only once `enabled`. */
export function useTranslationPrefs(enabled: boolean): TranslationPrefs | null {
  return useSyncExternalStore(enabled ? prefs.subscribe : never, enabled ? prefs.get : noPrefs);
}

/** For tests: forgets what was read. */
export function resetTranslationShared(): void {
  usable.reset();
  prefs.reset();
}
