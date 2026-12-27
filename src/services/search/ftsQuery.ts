/**
 * Free text as an FTS5 MATCH expression for `messages_fts`.
 *
 * The index uses the trigram tokenizer: a quoted string matches wherever it
 * appears inside the text, whatever the letter case, and a string shorter
 * than three characters matches nothing at all. Every term is therefore
 * sent as a quoted string, so that no character typed by the user (or
 * written by a model) is read as FTS5 syntax, and the terms too short for
 * the index are given back apart for the caller to apply some other way.
 */

/** The shortest string the trigram index can find. */
export const MIN_FTS_CHARS = 3;

export interface FreeTextTerms {
  /** Words and quoted phrases the index can find. */
  terms: string[];
  /** Words too short for the index. */
  shortTerms: string[];
}

const EDGE_PUNCTUATION_START = /^[,;:!?()[\]{}«»“”'`]+/;
const EDGE_PUNCTUATION_END = /[,;:!?()[\]{}«»“”'`.]+$/;

function cleanWord(word: string): string {
  return word.replace(EDGE_PUNCTUATION_START, "").replace(EDGE_PUNCTUATION_END, "");
}

/**
 * Splits free text into search terms: words separated by spaces (the
 * punctuation around them dropped) and "quoted phrases" kept whole. Each
 * term appears once.
 */
export function splitFreeText(text: string): FreeTextTerms {
  const terms: string[] = [];
  const shortTerms: string[] = [];
  const seen = new Set<string>();

  for (const match of text.matchAll(/"([^"]*)"|(\S+)/g)) {
    // A lone quote mark, or a character SQLite cannot carry in a string, is not part of any term.
    const term =
      match[1] !== undefined
        ? match[1].replace(/\u0000/g, "").replace(/\s+/g, " ").trim()
        : cleanWord((match[2] ?? "").replace(/["\u0000]/g, ""));
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ([...term].length >= MIN_FTS_CHARS ? terms : shortTerms).push(term);
  }
  return { terms, shortTerms };
}

function quoted(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/**
 * Rows that contain the text word for word, as it was typed. Null when the
 * text is too short for the index to find.
 */
export function ftsMatchPhrase(text: string): string | null {
  const whole = text.replace(/["\u0000]/g, "").replace(/\s+/g, " ").trim();
  return [...whole].length < MIN_FTS_CHARS ? null : quoted(whole);
}

/**
 * Rows that contain every term. `phrase`, when given, is the text as it was
 * typed: rows that contain it word for word match too, and come first.
 */
export function ftsMatchAll(terms: string[], phrase?: string): string {
  const all = terms.map(quoted).join(" AND ");
  const whole = phrase === undefined ? null : ftsMatchPhrase(phrase);
  if (whole === null || terms.length === 0) return all;
  return `${whole} OR (${all})`;
}

/** Rows that contain at least one term; the ones with more of them (and the rarer ones) rank first. */
export function ftsMatchAny(terms: string[]): string {
  return terms.map(quoted).join(" OR ");
}

/** A value for `LIKE ... ESCAPE '\'` that finds the text anywhere, taken literally. */
export function likeContains(text: string): string {
  return `%${text.replace(/[\\%_]/g, "\\$&")}%`;
}
