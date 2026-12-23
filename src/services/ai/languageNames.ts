/**
 * Language names for the interface and for prompts. No detector and no model
 * here, so the views can import it without loading either.
 */

const displayNames = new Map<string, Intl.DisplayNames | null>();

function namesIn(locale: string): Intl.DisplayNames | null {
  if (!displayNames.has(locale)) {
    try {
      displayNames.set(locale, new Intl.DisplayNames([locale], { type: "language" }));
    } catch {
      displayNames.set(locale, null);
    }
  }
  return displayNames.get(locale) ?? null;
}

/** "en-US" and "EN" are both "en". Returns "" for anything that is not a language code. */
export function normalizeLanguage(lang: string | null | undefined): string {
  const primary = (lang ?? "").trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return /^[a-z]{2,3}$/.test(primary) ? primary : "";
}

/**
 * The name of a language (ISO 639-1 code) in lower case: "inglese",
 * "tedesco". Written in Italian unless `displayIn` asks for another
 * language. An unknown code is returned as it is.
 */
export function languageName(lang: string, displayIn = "it"): string {
  const code = normalizeLanguage(lang);
  if (!code) return lang;
  try {
    const name = namesIn(displayIn)?.of(code);
    if (name && name.toLowerCase() !== code) return name.toLocaleLowerCase(displayIn);
  } catch {
    // an unsupported code: shown as it is
  }
  return code;
}

/** "dall'inglese", "dal tedesco", "dallo spagnolo": the language a text is translated from. */
export function fromLanguage(lang: string): string {
  const name = languageName(lang);
  if (/^[aeiouh]/i.test(name)) return `dall'${name}`;
  if (/^(?:s[^aeiou]|z|gn|ps|pn|x|y)/i.test(name)) return `dallo ${name}`;
  return `dal ${name}`;
}

/** The languages offered under "Traduci in…". */
export const COMMON_TRANSLATION_TARGETS: readonly string[] = ["it", "en", "fr", "de", "es", "pt"];
