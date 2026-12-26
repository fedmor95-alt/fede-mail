import { countSearchOperators, type ParsedSearchQuery } from "./searchParser";
import { ftsMatchAll, ftsMatchAny, ftsMatchPhrase, likeContains, splitFreeText } from "./ftsQuery";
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
  /**
   * One row per conversation instead of one per message: the newest of its
   * messages that match, the conversations with the newest one first.
   */
  perThread?: boolean;
  /** Of what the query finds, only the messages not read yet. */
  unreadOnly?: boolean;
}

/**
 * The columns a word too short for the full-text index is looked for in:
 * the same ones the index covers.
 */
const SHORT_TERM_COLUMNS = ["m.subject", "m.from_name", "m.from_address", "m.snippet", "m.body_text"];
/** Short words past this many are not looked for: each one is a scan, and SQLite limits how deep a condition can go. */
const MAX_SHORT_TERMS = 8;
/** An operator's value is cut here: SQLite refuses a LIKE pattern that is very long. */
const MAX_OPERATOR_VALUE_CHARS = 200;

function capped(value: string): string {
  return value.length <= MAX_OPERATOR_VALUE_CHARS ? value : [...value].slice(0, MAX_OPERATOR_VALUE_CHARS).join("");
}

const COLUMNS = `m.id as message_id,
    m.account_id,
    m.thread_id,
    m.subject,
    m.from_name,
    m.from_address,
    m.snippet,
    m.date`;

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
  const param = (value: unknown): string => {
    params.push(value);
    return `$${paramIdx++}`;
  };

  const whereClauses: string[] = [];
  const perThread = options.perThread === true;
  // Ordering by relevance needs the index joined in; one row per
  // conversation is ordered by date, and only asks the index which rows match.
  let rankedByFts = false;

  // Free text search via FTS5. Every term goes in as a quoted string, so
  // nothing in it is read as FTS5 syntax.
  const any = options.match === "any";
  const split = splitFreeText(parsed.freeText);
  const meaningful = any ? withoutStopWords(split.terms) : split.terms;
  const terms = meaningful.length > 0 ? meaningful : split.terms;
  // The text as it was typed, when it is more than one word and has no quoting of its own.
  const phrase =
    !any && split.terms.length + split.shortTerms.length > 1 && !parsed.freeText.includes('"')
      ? ftsMatchPhrase(parsed.freeText)
      : null;
  const inIndex = (match: string) => `m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${param(match)})`;

  if (terms.length > 0) {
    const match = any ? ftsMatchAny(terms) : ftsMatchAll(terms, phrase === null ? undefined : parsed.freeText);
    if (perThread) {
      whereClauses.push(inIndex(match));
    } else {
      rankedByFts = true;
      whereClauses.push(`messages_fts MATCH ${param(match)}`);
    }
  }

  // Words under three characters are not in the (trigram) index: they are
  // looked for with LIKE in the columns the index covers. Articles and
  // prepositions ("la", "di") are not asked for at all, unless there is
  // nothing else; when any word is enough, short words only count if there
  // is no longer word to rank by.
  let shortTerms: string[];
  if (any) {
    shortTerms = terms.length === 0 ? split.shortTerms : [];
  } else {
    const meaningfulShort = withoutStopWords(split.shortTerms);
    shortTerms = meaningfulShort.length > 0 || terms.length > 0 ? meaningfulShort : split.shortTerms;
  }
  shortTerms = shortTerms.slice(0, MAX_SHORT_TERMS);
  if (shortTerms.length > 0) {
    const hasPhrase = phrase !== null ? inIndex(phrase) : null;
    const shortClauses = shortTerms.map((term) => {
      const pattern = param(likeContains(term));
      return `(${SHORT_TERM_COLUMNS.map((column) => `${column} LIKE ${pattern} ESCAPE '\\'`).join(" OR ")})`;
    });
    const short = shortClauses.join(any ? " OR " : " AND ");
    // A message that has the text exactly as typed needs no further proof.
    whereClauses.push(hasPhrase !== null ? `(${hasPhrase} OR (${short}))` : `(${short})`);
  }

  // Text with no word in it ("??", "...") finds nothing, rather than everything.
  if (
    parsed.freeText.trim() !== "" &&
    split.terms.length + split.shortTerms.length === 0 &&
    countSearchOperators(parsed) === 0
  ) {
    whereClauses.push("0");
  }

  // Account filter
  if (accountId) {
    whereClauses.push(`m.account_id = ${param(accountId)}`);
  }

  // from: operator (the value is taken literally: % and _ are not wildcards)
  if (parsed.from) {
    const pattern = param(likeContains(capped(parsed.from)));
    whereClauses.push(`(m.from_address LIKE ${pattern} ESCAPE '\\' OR m.from_name LIKE ${pattern} ESCAPE '\\')`);
  }

  // to: operator
  if (parsed.to) {
    whereClauses.push(`m.to_addresses LIKE ${param(likeContains(capped(parsed.to)))} ESCAPE '\\'`);
  }

  // subject: operator
  if (parsed.subject) {
    whereClauses.push(`m.subject LIKE ${param(likeContains(capped(parsed.subject)))} ESCAPE '\\'`);
  }

  // has:attachment
  if (parsed.hasAttachment) {
    whereClauses.push(
      `EXISTS (SELECT 1 FROM attachments a WHERE a.account_id = m.account_id AND a.message_id = m.id)`,
    );
  }

  // is:unread
  if (parsed.isUnread || options.unreadOnly) {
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
    whereClauses.push(`m.date < ${param(parsed.before)}`);
  }

  // after: date, that day included (as Gmail does)
  if (parsed.after !== undefined) {
    whereClauses.push(`m.date >= ${param(parsed.after)}`);
  }

  // label: operator
  if (parsed.label) {
    whereClauses.push(
      `EXISTS (SELECT 1 FROM thread_labels tl JOIN labels l ON l.account_id = tl.account_id AND l.id = tl.label_id WHERE tl.account_id = m.account_id AND tl.thread_id = m.thread_id AND LOWER(l.name) = LOWER(${param(capped(parsed.label))}))`,
    );
  }

  const whereStr = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const limitParam = param(limit);

  if (perThread) {
    const sql = `SELECT message_id, account_id, thread_id, subject, from_name, from_address, snippet, date, 0 as rank
  FROM (
    SELECT
    ${COLUMNS},
    ROW_NUMBER() OVER (PARTITION BY m.account_id, m.thread_id ORDER BY m.date DESC, m.id) AS place
    FROM messages m
    ${whereStr}
  )
  WHERE place = 1
  ORDER BY date DESC
  LIMIT ${limitParam}`;
    return { sql, params };
  }

  const fromClause = rankedByFts
    ? "FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid"
    : "FROM messages m";
  // Among messages that match equally well, the newest first.
  const orderBy = rankedByFts ? "ORDER BY rank, m.date DESC" : "ORDER BY m.date DESC";

  const sql = `SELECT DISTINCT
    ${COLUMNS},
    ${rankedByFts ? "rank" : "0 as rank"}
  ${fromClause}
  ${whereStr}
  ${orderBy}
  LIMIT ${limitParam}`;

  return { sql, params };
}
