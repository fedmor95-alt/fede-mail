import { getDb } from "./connection";
import { parseSearchQuery, hasSearchCriteria, type ParsedSearchQuery } from "../search/searchParser";
import { buildSearchQuery } from "../search/searchQueryBuilder";
import { splitFreeText } from "../search/ftsQuery";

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
   * "all" (the default): every word of the free text must be in the message;
   * when no message has them all, the best partial matches are returned
   * instead. "any": one word is enough from the start, best matches first.
   */
  match?: "all" | "any";
}

/** How many partial matches stand in for a search that found nothing. */
const PARTIAL_MATCH_LIMIT = 50;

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
  const db = await getDb();

  const text = query.trim();
  if (!text) return [];

  // Operators that say nothing usable ("has:nothing") leave the text to be
  // searched as it was typed.
  const withOperators = parseSearchQuery(text);
  const parsed: ParsedSearchQuery = hasSearchCriteria(withOperators) ? withOperators : { freeText: text };

  if (options.match === "any") {
    const { sql, params } = buildSearchQuery(parsed, accountId, limit, { match: "any" });
    return db.select<SearchResult[]>(sql, params);
  }

  const { sql, params } = buildSearchQuery(parsed, accountId, limit);
  const rows = await db.select<SearchResult[]>(sql, params);
  if (rows.length > 0 || splitFreeText(parsed.freeText).terms.length < 2) return rows;

  // No message has every word: the ones with most of them, a short list.
  const partial = buildSearchQuery(parsed, accountId, Math.min(limit, PARTIAL_MATCH_LIMIT), { match: "any" });
  return db.select<SearchResult[]>(partial.sql, partial.params);
}
