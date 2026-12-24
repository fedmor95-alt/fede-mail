import { useState } from "react";
import { X } from "lucide-react";
import { useTranslationPrefs, useTranslationUsable } from "@/hooks/translationShared";
import { COMMON_TRANSLATION_TARGETS, languageName } from "@/services/ai/languageNames";
import { setTranslationPref, setTranslationTarget } from "@/services/ai/translationPrefs";

function capitalized(text: string): string {
  return text.charAt(0).toLocaleUpperCase("it") + text.slice(1);
}

/**
 * What the user chose about translation, where it can be seen and changed:
 * the language to translate into, and the languages translated always or
 * never (chosen from the notice above a message, taken back here).
 */
export function TranslationSettings() {
  const usable = useTranslationUsable();
  const prefs = useTranslationPrefs(usable);
  const [error, setError] = useState<string | null>(null);

  if (!usable || !prefs) return null;

  const save = (change: Promise<void>) => {
    setError(null);
    change.catch(() => setError("Non sono riuscito a salvare la scelta. Riprova."));
  };
  const targets = COMMON_TRANSLATION_TARGETS.includes(prefs.target)
    ? COMMON_TRANSLATION_TARGETS
    : [prefs.target, ...COMMON_TRANSLATION_TARGETS];

  const list = (title: string, langs: string[], removeLabel: (name: string) => string) =>
    langs.length > 0 && (
      <div className="flex items-start justify-between gap-4">
        <span className="text-sm text-text-secondary shrink-0">{title}</span>
        <ul className="flex flex-wrap justify-end gap-1.5">
          {langs.map((lang) => {
            const name = languageName(lang);
            return (
              <li
                key={lang}
                className="flex items-center gap-1 pl-2 pr-1 py-0.5 text-xs text-text-primary bg-bg-tertiary border border-border-primary rounded-md"
              >
                {capitalized(name)}
                <button
                  type="button"
                  onClick={() => save(setTranslationPref(lang, "ask"))}
                  className="p-0.5 rounded text-text-tertiary hover:text-text-primary hover:bg-bg-hover"
                  title={removeLabel(name)}
                  aria-label={removeLabel(name)}
                >
                  <X size={12} />
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    );

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div>
          <label htmlFor="ai-translate-target" className="text-sm text-text-secondary">
            Traduci i messaggi in
          </label>
          <p className="text-xs text-text-tertiary mt-0.5">
            Ti propongo la traduzione dei messaggi scritti in un'altra lingua.
          </p>
        </div>
        <select
          id="ai-translate-target"
          value={prefs.target}
          onChange={(e) => save(setTranslationTarget(e.target.value))}
          className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none shrink-0 ml-4"
        >
          {targets.map((lang) => (
            <option key={lang} value={lang}>
              {capitalized(languageName(lang))}
            </option>
          ))}
        </select>
      </div>
      {list("Traduci sempre", prefs.always, (name) => `Non tradurre più da solo: ${name}`)}
      {list("Non tradurre mai", prefs.never, (name) => `Torna a proporre la traduzione: ${name}`)}
      {prefs.always.length === 0 && prefs.never.length === 0 && (
        <p className="text-xs text-text-tertiary">
          Le lingue da tradurre sempre o mai si scelgono dal menu dell'avviso sopra un messaggio, e poi si vedono qui.
        </p>
      )}
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}
