import { getDb } from "./connection";
import type { DbThread } from "./threads";

/**
 * Queries behind the background triage (one-line summaries and priority).
 * The results themselves live in `ai_results`, kind `triage`; a thread set
 * aside from the "Prioritarie" section has a row of kind `priority_dismissed`.
 */
export const TRIAGE_KIND = "triage";
export const PRIORITY_DISMISSED_KIND = "priority_dismissed";

const IN_INBOX = `EXISTS (SELECT 1 FROM thread_labels tl
  WHERE tl.account_id = t.account_id AND tl.thread_id = t.id AND tl.label_id = 'INBOX')`;
const NOT_SNOOZED = "IFNULL(t.is_snoozed, 0) = 0";

/** SQLite accepts 999 bound parameters per statement in older builds. */
const BATCH_SIZE = 500;

export interface TriageCandidateRow {
  id: string;
  account_id: string;
  subject: string | null;
  snippet: string | null;
  message_count: number;
  last_message_at: number | null;
  is_read: number;
  /** The fingerprint of the saved triage, or null when there is none. */
  triage_fingerprint: string | null;
}

/**
 * Inbox threads with a message since `sinceMs`, newest first, outside the
 * Promotions and Social categories, each with the fingerprint of its saved
 * triage. The caller decides which ones still need the model: the
 * fingerprint is computed in one place only (`threadFingerprint`).
 */
export async function getTriageCandidatePage(
  sinceMs: number,
  limit: number,
  offset: number,
): Promise<TriageCandidateRow[]> {
  const db = await getDb();
  return db.select<TriageCandidateRow[]>(
    `SELECT t.id, t.account_id, t.subject, t.snippet, t.message_count, t.last_message_at, t.is_read,
            ar.fingerprint AS triage_fingerprint
     FROM threads t
     LEFT JOIN ai_results ar ON ar.account_id = t.account_id AND ar.thread_id = t.id
       AND ar.kind = '${TRIAGE_KIND}' AND ar.key = ''
     WHERE t.last_message_at >= $1 AND ${NOT_SNOOZED} AND ${IN_INBOX}
       AND NOT EXISTS (SELECT 1 FROM thread_categories tc
         WHERE tc.account_id = t.account_id AND tc.thread_id = t.id AND tc.category IN ('Promotions', 'Social'))
     ORDER BY t.last_message_at DESC, t.id DESC
     LIMIT $2 OFFSET $3`,
    [sinceMs, limit, offset],
  );
}

export interface MessageHead {
  id: string;
  account_id: string;
  thread_id: string;
  from_address: string | null;
  from_name: string | null;
  date: number;
}

/** Who wrote each message of the given threads and when, oldest first. No bodies. */
export async function getMessageHeadsForThreads(accountId: string, threadIds: string[]): Promise<MessageHead[]> {
  if (threadIds.length === 0) return [];
  const db = await getDb();
  const heads: MessageHead[] = [];
  for (let start = 0; start < threadIds.length; start += BATCH_SIZE) {
    const batch = threadIds.slice(start, start + BATCH_SIZE);
    const placeholders = batch.map((_, i) => `$${i + 2}`).join(", ");
    heads.push(
      ...(await db.select<MessageHead[]>(
        `SELECT id, account_id, thread_id, from_address, from_name, date FROM messages
         WHERE account_id = $1 AND thread_id IN (${placeholders})
         ORDER BY date ASC`,
        [accountId, ...batch],
      )),
    );
  }
  return heads;
}

/** The addresses each mail account writes from (its own and its aliases), lower case. */
export async function getOwnAddresses(): Promise<Map<string, Set<string>>> {
  const db = await getDb();
  const rows = await db.select<{ account_id: string; email: string | null }[]>(
    `SELECT id AS account_id, email FROM accounts
     UNION SELECT account_id, email FROM send_as_aliases`,
  );
  const own = new Map<string, Set<string>>();
  for (const row of rows) {
    const email = row.email?.trim().toLowerCase();
    if (!email) continue;
    const set = own.get(row.account_id) ?? new Set<string>();
    set.add(email);
    own.set(row.account_id, set);
  }
  return own;
}

export interface TriageResultRow {
  account_id: string;
  thread_id: string;
  fingerprint: string;
  content: string;
  message_count: number;
  last_message_at: number | null;
}

/**
 * The saved triage of the given threads with what its validity depends on
 * (the thread's message count and last message time). `accountId` null
 * reads across every mail account.
 */
export async function getTriageRowsForThreads(
  accountId: string | null,
  threadIds: string[],
): Promise<TriageResultRow[]> {
  if (threadIds.length === 0) return [];
  const db = await getDb();
  const found: TriageResultRow[] = [];
  for (let start = 0; start < threadIds.length; start += BATCH_SIZE) {
    const batch = threadIds.slice(start, start + BATCH_SIZE);
    const params: unknown[] = [];
    let accountFilter = "";
    if (accountId !== null) {
      params.push(accountId);
      accountFilter = ` AND ar.account_id = $${params.length}`;
    }
    const placeholders = batch.map((id) => {
      params.push(id);
      return `$${params.length}`;
    });
    found.push(
      ...(await db.select<TriageResultRow[]>(
        `SELECT ar.account_id, ar.thread_id, ar.fingerprint, ar.content, t.message_count, t.last_message_at
         FROM ai_results ar
         INNER JOIN threads t ON t.account_id = ar.account_id AND t.id = ar.thread_id
         WHERE ar.kind = '${TRIAGE_KIND}' AND ar.key = ''${accountFilter}
           AND ar.thread_id IN (${placeholders.join(", ")})`,
        params,
      )),
    );
  }
  return found;
}

export interface PriorityRow extends DbThread {
  triage_content: string;
  triage_fingerprint: string;
  dismissed_fingerprint: string | null;
}

/**
 * Inbox threads with a message since `sinceMs` whose saved triage says
 * "high", newest first, with the sender of their latest message. Rows may be
 * out of date or set aside: the caller checks the fingerprints.
 */
export async function getHighPriorityRows(
  accountId: string | null,
  sinceMs: number,
  limit: number,
): Promise<PriorityRow[]> {
  const db = await getDb();
  return db.select<PriorityRow[]>(
    `SELECT t.*, m.from_name, m.from_address,
            ar.content AS triage_content, ar.fingerprint AS triage_fingerprint,
            d.fingerprint AS dismissed_fingerprint
     FROM threads t
     INNER JOIN ai_results ar ON ar.account_id = t.account_id AND ar.thread_id = t.id
       AND ar.kind = '${TRIAGE_KIND}' AND ar.key = ''
     LEFT JOIN ai_results d ON d.account_id = t.account_id AND d.thread_id = t.id
       AND d.kind = '${PRIORITY_DISMISSED_KIND}' AND d.key = ''
     LEFT JOIN messages m ON m.rowid = (
       SELECT m2.rowid FROM messages m2
       WHERE m2.account_id = t.account_id AND m2.thread_id = t.id
       ORDER BY m2.date DESC LIMIT 1)
     WHERE ($1 IS NULL OR t.account_id = $1)
       AND t.last_message_at >= $2 AND ${NOT_SNOOZED} AND ${IN_INBOX}
       AND ar.content LIKE '%"priority":"high"%'
     ORDER BY t.last_message_at DESC, t.id DESC
     LIMIT $3`,
    [accountId, sinceMs, limit],
  );
}
