import { getDb } from "./connection";
import { parseSearchQuery, hasSearchCriteria, type ParsedSearchQuery } from "../search/searchParser";
import { buildSearchQuery } from "../search/searchQueryBuilder";
import { MIN_FTS_CHARS, ftsMatchAny, splitFreeText } from "../search/ftsQuery";

export interface SearchResult {
  message_id: string;
  account_id: string;
  thread_id: string;
  subject: string | null;
  from_name: string | null;
  from_address: string | null;
  snippet: string | null;
  date: number;
  rank: number;
}

export interface SearchMessagesOptions {
  /**
   * "all" (the default): every word of the free text must be in the message.
   * "any": one word is enough, best matches first.
   */
  match?: "all" | "any";
  /**
   * With "all": when no message has every word, return the best partial
   * matches instead of nothing (see `searchPartialMatches`). Off unless
   * asked for: the caller cannot tell the two kinds of result apart.
   */
  partialFallback?: boolean;
  /**
   * One row per conversation (its newest matching message), the
   * conversations with the newest one first, instead of one row per message
   * by relevance.
   */
  perThread?: boolean;
}

/** How many partial matches stand in for a search that found nothing. */
const PARTIAL_MATCH_LIMIT = 50;

/** The query as the search understands it; null when it has nothing to search for. */
function understood(query: string): ParsedSearchQuery | null {
  const text = query.trim();
  if (!text) return null;
  // Operators that say nothing usable ("has:nothing") leave the text to be
  // searched as it was typed.
  const withOperators = parseSearchQuery(text);
  const parsed: ParsedSearchQuery = hasSearchCriteria(withOperators) ? withOperators : { freeText: text };
  // Punctuation alone ("??", "...") is not something to look for.
  return hasSearchCriteria(parsed) ? parsed : null;
}

/**
 * Full-text search across messages using FTS5.
 * Supports search operators: from:, to:, subject:, has:attachment, is:unread, etc.
 */
export async function searchMessages(
  query: string,
  accountId?: string,
  limit = 50,
  options: SearchMessagesOptions = {},
): Promise<SearchResult[]> {
  const parsed = understood(query);
  if (!parsed) return [];
  const db = await getDb();

  const { sql, params } = buildSearchQuery(parsed, accountId, limit, {
    match: options.match,
    perThread: options.perThread,
  });
  const rows = await db.select<SearchResult[]>(sql, params);
  if (rows.length > 0 || options.match === "any" || !options.partialFallback) return rows;
  return searchPartialMatches(query, accountId, limit, { perThread: options.perThread });
}

/**
 * For a search that found no message with every word: the messages that
 * have at least one of the words that carry meaning, the ones with more of
 * them first; a short list. Operators still apply in full. Empty when the
 * text has fewer than two words the index can find: one word that is not
 * there has no partial match.
 */
export async function searchPartialMatches(
  query: string,
  accountId?: string,
  limit = PARTIAL_MATCH_LIMIT,
  options: Pick<SearchMessagesOptions, "perThread"> = {},
): Promise<SearchResult[]> {
  const parsed = understood(query);
  if (!parsed || splitFreeText(parsed.freeText).terms.length < 2) return [];
  const db = await getDb();
  const { sql, params } = buildSearchQuery(parsed, accountId, Math.min(limit, PARTIAL_MATCH_LIMIT), {
    match: "any",
    perThread: options.perThread,
  });
  return db.select<SearchResult[]>(sql, params);
}

/** A word to look for, with the looser form that also finds its other endings. */
export interface SearchWord {
  /** The word as it was written. */
  word: string;
  /** A part of the word that its other forms share ("fattur" for "fattura"). */
  stem?: string;
}

export interface ThreadWordMatch extends SearchResult {
  /** How many of the words the message has, in any form. */
  matchedWords: number;
  /** How many of the words the message has exactly as written. */
  exactWords: number;
}

/** Words past this many are not looked for: each one is a lookup of its own. */
const MAX_SEARCH_WORDS = 12;

/**
 * The conversations that have at least one of the words, one row each: the
 * message of the conversation with the most of the words. Ordered by how
 * many words that message has, then by how many of them are exactly as
 * written (a question about "Franco" is not answered by "Francesca"), then
 * from the newest. Words too short for the index are looked for (in the
 * subject, sender, preview and text) only when no word is long enough.
 */
export async function searchThreadsByWords(
  words: SearchWord[],
  accountId?: string,
  limit = 50,
): Promise<ThreadWordMatch[]> {
  const seen = new Set<string>();
  const usable: Required<SearchWord>[] = [];
  const short: string[] = [];
  for (const { word, stem } of words) {
    const clean = word.replace(/["\u0000]/g, "").trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    if ([...clean].length < MIN_FTS_CHARS) {
      short.push(clean);
      continue;
    }
    const loose = (stem ?? "").replace(/["\u0000]/g, "").trim();
    // A stem the index cannot find, or that is not part of the word, finds nothing more than the word.
    const usableStem = [...loose].length >= MIN_FTS_CHARS && key.includes(loose.toLowerCase()) ? loose : clean;
    usable.push({ word: clean, stem: usableStem });
  }

  const db = await getDb();

  if (usable.length === 0) {
    if (short.length === 0) return [];
    const { sql, params } = buildSearchQuery({ freeText: short.map((w) => `"${w}"`).join(" ") }, accountId, limit, {
      match: "any",
      perThread: true,
    });
    const rows = await db.select<SearchResult[]>(sql, params);
    return rows.map((row) => ({ ...row, matchedWords: 1, exactWords: 1 }));
  }

  const looked = usable.slice(0, MAX_SEARCH_WORDS);
  const params: unknown[] = [];
  const has = (term: string): string => {
    params.push(ftsMatchAny([term]));
    return `(m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH $${params.length}))`;
  };
  // A message that has the word has its stem too: the stems alone say which rows to look at.
  params.push(ftsMatchAny(looked.map((w) => w.stem)));
  const candidates = `m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH $1)`;
  const matched = looked.map((w) => has(w.stem)).join(" + ");
  const exact = looked.map((w) => has(w.word)).join(" + ");
  let account = "";
  if (accountId) {
    params.push(accountId);
    account = ` AND m.account_id = $${params.length}`;
  }
  params.push(limit);

  const sql = `SELECT message_id, account_id, thread_id, subject, from_name, from_address, snippet, date,
    0 as rank, matched_words as matchedWords, exact_words as exactWords
  FROM (
    SELECT hit.*,
      ROW_NUMBER() OVER (
        PARTITION BY hit.account_id, hit.thread_id
        ORDER BY hit.matched_words DESC, hit.exact_words DESC, hit.date DESC, hit.message_id
      ) AS place
    FROM (
      SELECT
        m.id as message_id,
        m.account_id as account_id,
        m.thread_id as thread_id,
        m.subject as subject,
        m.from_name as from_name,
        m.from_address as from_address,
        m.snippet as snippet,
        m.date as date,
        (${matched}) as matched_words,
        (${exact}) as exact_words
      FROM messages m
      WHERE ${candidates}${account}
    ) hit
  )
  WHERE place = 1
  ORDER BY matched_words DESC, exact_words DESC, date DESC
  LIMIT $${params.length}`;

  return db.select<ThreadWordMatch[]>(sql, params);
}
