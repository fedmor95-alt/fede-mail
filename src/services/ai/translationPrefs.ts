import { getSetting, setSetting } from "@/services/db/settings";
import { normalizeLanguage } from "./languageNames";

/**
 * What the user chose about translation: the language to translate into and
 * the languages to translate always or never. Kept apart from the
 * translation service so that views can read it without loading the
 * language detector.
 */

const TARGET_SETTING = "ai_translate_target";
const ALWAYS_SETTING = "ai_translate_always";
const NEVER_SETTING = "ai_translate_never";
const DEFAULT_TARGET = "it";

export interface TranslationPrefs {
  /** The language messages are translated into (ISO 639-1). */
  target: string;
  /** Languages translated as soon as a message is opened. */
  always: string[];
  /** Languages for which translation is never offered. */
  never: string[];
}

export type TranslationPrefMode = "always" | "never" | "ask";

function readLanguageList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map((item) => (typeof item === "string" ? normalizeLanguage(item) : "")).filter(Boolean))];
  } catch {
    return [];
  }
}

export async function getTranslationPrefs(): Promise<TranslationPrefs> {
  const [target, always, never] = await Promise.all([
    getSetting(TARGET_SETTING),
    getSetting(ALWAYS_SETTING),
    getSetting(NEVER_SETTING),
  ]);
  return {
    target: normalizeLanguage(target) || DEFAULT_TARGET,
    always: readLanguageList(always),
    never: readLanguageList(never),
  };
}

const prefsListeners = new Set<() => void>();

/** Called (in this window) after a translation preference is changed. */
export function onTranslationPrefsChanged(listener: () => void): () => void {
  prefsListeners.add(listener);
  return () => {
    prefsListeners.delete(listener);
  };
}

function prefsChanged(): void {
  for (const listener of [...prefsListeners]) listener();
}

/**
 * What to do with messages written in `lang`: translate them as soon as they
 * are opened ("always"), never offer to ("never"), or offer each time ("ask").
 */
export async function setTranslationPref(lang: string, mode: TranslationPrefMode): Promise<void> {
  const code = normalizeLanguage(lang);
  if (!code) return;
  const prefs = await getTranslationPrefs();
  const without = (list: string[]) => list.filter((item) => item !== code);
  const always = mode === "always" ? [...without(prefs.always), code] : without(prefs.always);
  const never = mode === "never" ? [...without(prefs.never), code] : without(prefs.never);
  await setSetting(ALWAYS_SETTING, JSON.stringify(always));
  await setSetting(NEVER_SETTING, JSON.stringify(never));
  prefsChanged();
}

/** Sets the language messages are translated into. */
export async function setTranslationTarget(lang: string): Promise<void> {
  const code = normalizeLanguage(lang);
  if (!code) return;
  await setSetting(TARGET_SETTING, code);
  prefsChanged();
}
