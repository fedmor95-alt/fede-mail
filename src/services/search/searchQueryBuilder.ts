import type { ParsedSearchQuery } from "./searchParser";
import { ftsMatchAll, ftsMatchAny, likeContains, splitFreeText } from "./ftsQuery";
import { withoutStopWords } from "./stopWords";

interface BuiltQuery {
  sql: string;
  params: unknown[];
}

export interface SearchBuildOptions {
  /**
   * How the free text must match. "all" (the default): every word is there,
   * and messages with the text exactly as typed come first. "any": at least
   * one of the words that carry meaning is there, best matches first.
   * Operators always apply in full.
   */
  match?: "all" | "any";
}

/** The columns a word too short for the full-text index is looked for in. */
const SHORT_TERM_COLUMNS = ["m.subject", "m.from_name", "m.from_address", "m.snippet"];

/**
 * Build a parameterized SQL query from a parsed search query.
 * Returns { sql, params } for safe execution.
 */
export function buildSearchQuery(
  parsed: ParsedSearchQuery,
  accountId?: string,
  limit = 50,
  options: SearchBuildOptions = {},
): BuiltQuery {
  const params: unknown[] = [];
  let paramIdx = 1;

  const whereClauses: string[] = [];
  let needsFts = false;

  // Base query - we'll add FTS join conditionally
  let fromClause = "FROM messages m";

  // Free text search via FTS5. Every term goes in as a quoted string, so
  // nothing in it is read as FTS5 syntax.
  const any = options.match === "any";
  const split = splitFreeText(parsed.freeText);
  const meaningful = any ? withoutStopWords(split.terms) : split.terms;
  const terms = meaningful.length > 0 ? meaningful : split.terms;
  if (terms.length > 0) {
    needsFts = true;
    fromClause = "FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid";
    whereClauses.push(`messages_fts MATCH $${paramIdx}`);
    const typedAsIs = terms.length + split.shortTerms.length > 1 && !parsed.freeText.includes('"');
    params.push(any ? ftsMatchAny(terms) : ftsMatchAll(terms, typedAsIs ? parsed.freeText : undefined));
    paramIdx++;
  }

  // Words under three characters are not in the (trigram) index: they are
  // looked for in the subject, the sender and the preview instead. When any
  // word is enough they only count if there is no longer word to rank by.
  if (!any || terms.length === 0) {
    const shortClauses: string[] = [];
    for (const term of split.shortTerms) {
      const columns = SHORT_TERM_COLUMNS.map((column) => `${column} LIKE $${paramIdx} ESCAPE '\\'`);
      shortClauses.push(`(${columns.join(" OR ")})`);
      params.push(likeContains(term));
      paramIdx++;
    }
    if (shortClauses.length > 0) {
      whereClauses.push(any ? `(${shortClauses.join(" OR ")})` : shortClauses.join(" AND "));
    }
  }

  // Account filter
  if (accountId) {
    whereClauses.push(`m.account_id = $${paramIdx}`);
    params.push(accountId);
    paramIdx++;
  }

  // from: operator
  if (parsed.from) {
    whereClauses.push(`(m.from_address LIKE '%' || $${paramIdx} || '%' OR m.from_name LIKE '%' || $${paramIdx} || '%')`);
    params.push(parsed.from);
    paramIdx++;
  }

  // to: operator
  if (parsed.to) {
    whereClauses.push(`m.to_addresses LIKE '%' || $${paramIdx} || '%'`);
    params.push(parsed.to);
    paramIdx++;
  }

  // subject: operator
  if (parsed.subject) {
    whereClauses.push(`m.subject LIKE '%' || $${paramIdx} || '%'`);
    params.push(parsed.subject);
    paramIdx++;
  }

  // has:attachment
  if (parsed.hasAttachment) {
    whereClauses.push(
      `EXISTS (SELECT 1 FROM attachments a WHERE a.account_id = m.account_id AND a.message_id = m.id)`,
    );
  }

  // is:unread
  if (parsed.isUnread) {
    whereClauses.push(`m.is_read = 0`);
  }

  // is:read
  if (parsed.isRead) {
    whereClauses.push(`m.is_read = 1`);
  }

  // is:starred
  if (parsed.isStarred) {
    whereClauses.push(`m.is_starred = 1`);
  }

  // before: date (timestamps are milliseconds, like messages.date)
  if (parsed.before !== undefined) {
    whereClauses.push(`m.date < $${paramIdx}`);
    params.push(parsed.before);
    paramIdx++;
  }

  // after: date, that day included (as Gmail does)
  if (parsed.after !== undefined) {
    whereClauses.push(`m.date >= $${paramIdx}`);
    params.push(parsed.after);
    paramIdx++;
  }

  // label: operator
  if (parsed.label) {
    whereClauses.push(
      `EXISTS (SELECT 1 FROM thread_labels tl JOIN labels l ON l.account_id = tl.account_id AND l.id = tl.label_id WHERE tl.account_id = m.account_id AND tl.thread_id = m.thread_id AND LOWER(l.name) = LOWER($${paramIdx}))`,
    );
    params.push(parsed.label);
    paramIdx++;
  }

  const whereStr = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const orderBy = needsFts ? "ORDER BY rank" : "ORDER BY m.date DESC";

  params.push(limit);

  const sql = `SELECT DISTINCT
    m.id as message_id,
    m.account_id,
    m.thread_id,
    m.subject,
    m.from_name,
    m.from_address,
    m.snippet,
    m.date,
    ${needsFts ? "rank" : "0 as rank"}
  ${fromClause}
  ${whereStr}
  ${orderBy}
  LIMIT $${paramIdx}`;

  return { sql, params };
}
