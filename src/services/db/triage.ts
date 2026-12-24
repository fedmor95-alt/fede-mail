import { getDb } from "./connection";
import type { DbThread } from "./threads";

/**
 * Queries behind the background triage (one-line summaries and priority).
 * The results themselves live in `ai_results`, kind `triage`; a thread set
 * aside from the "Prioritarie" section has a row of kind `priority_dismissed`,
 * and a thread the model could not handle a row of kind `triage_attempts`.
 *
 * A triage describes the mail a thread RECEIVED. What the user writes in it
 * (a reply, and above all a draft, which is saved again every few seconds
 * while it is being typed) does not make it out of date: its fingerprint is
 * computed here, in SQL, from the received messages only.
 */
export const TRIAGE_KIND = "triage";
export const TRIAGE_ATTEMPTS_KIND = "triage_attempts";
export const PRIORITY_DISMISSED_KIND = "priority_dismissed";

const IN_INBOX = `EXISTS (SELECT 1 FROM thread_labels tl
  WHERE tl.account_id = t.account_id AND tl.thread_id = t.id AND tl.label_id = 'INBOX')`;
const NOT_SNOOZED = "IFNULL(t.is_snoozed, 0) = 0";
const HAS_DRAFT = `EXISTS (SELECT 1 FROM thread_labels dl
  WHERE dl.account_id = t.account_id AND dl.thread_id = t.id AND dl.label_id = 'DRAFT')`;
/** Reaches `idx_threads_date (account_id, last_message_at)` when every account is wanted. */
const ANY_ACCOUNT = "t.account_id IN (SELECT id FROM accounts)";

/**
 * True for a message somebody else wrote: not sent from one of the account's
 * addresses and, for IMAP (where the folder is known per message), not
 * sitting in the Drafts or Sent folder.
 */
function receivedSql(m: string): string {
  return `NOT EXISTS (SELECT 1 FROM accounts oa
      WHERE oa.id = ${m}.account_id AND LOWER(TRIM(oa.email)) = LOWER(TRIM(${m}.from_address)))
    AND NOT EXISTS (SELECT 1 FROM send_as_aliases os
      WHERE os.account_id = ${m}.account_id AND LOWER(TRIM(os.email)) = LOWER(TRIM(${m}.from_address)))
    AND (${m}.imap_folder IS NULL OR NOT EXISTS (SELECT 1 FROM labels fl
      WHERE fl.account_id = ${m}.account_id AND fl.id IN ('DRAFT', 'SENT') AND fl.imap_folder_path = ${m}.imap_folder))`;
}

const RECEIVED_OF_THREAD = `FROM messages rm
  WHERE rm.account_id = t.account_id AND rm.thread_id = t.id AND ${receivedSql("rm")}`;

/**
 * What a triage of thread `t` is saved with: how many messages it received
 * and when the newest arrived, in the format of
 * `threadFingerprint({ messageCount, lastMessageAt })`. It is written here
 * and nowhere else, so what is saved and what is compared always agree.
 */
export const RECEIVED_FINGERPRINT_SQL = `(SELECT 't' || COUNT(*) || ':' || IFNULL(MAX(rm.date), 0) ${RECEIVED_OF_THREAD})`;
const RECEIVED_LAST_AT = `(SELECT MAX(rm.date) ${RECEIVED_OF_THREAD})`;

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
  /** 1 when the thread carries the DRAFT label (one of its messages is a draft). */
  has_draft: number;
  /** When the newest message somebody else wrote arrived. */
  received_last_at: number;
  /** The fingerprint a triage of the thread as it is now is saved with. */
  received_fingerprint: string;
  /** How many answers with nothing usable the thread has had as it is now. */
  attempts: number;
}

/**
 * The inbox threads that need the model, newest first: mail received since
 * `sinceMs`, outside the Promotions and Social categories, whose saved
 * triage is missing or older than the last message received, and that the
 * model has not already failed on `maxAttempts` times as they are now.
 * One query, no paging: only real candidates come back.
 */
export async function getTriageCandidates(
  sinceMs: number,
  limit: number,
  maxAttempts: number,
): Promise<TriageCandidateRow[]> {
  const db = await getDb();
  // LIMIT -1 keeps SQLite from merging the inner query into the outer one,
  // which would count each thread's messages again for every comparison.
  const rows = await db.select<
    (Omit<TriageCandidateRow, "attempts"> & { attempts_fingerprint: string | null; attempts_content: string | null })[]
  >(
    `SELECT c.id, c.account_id, c.subject, c.snippet, c.message_count, c.last_message_at, c.is_read,
            c.has_draft, c.received_last_at, c.received_fingerprint, c.attempts_fingerprint, c.attempts_content
     FROM (
       SELECT t.id, t.account_id, t.subject, t.snippet, t.message_count, t.last_message_at, t.is_read,
              ${HAS_DRAFT} AS has_draft,
              ${RECEIVED_LAST_AT} AS received_last_at,
              ${RECEIVED_FINGERPRINT_SQL} AS received_fingerprint,
              ar.fingerprint AS triage_fingerprint,
              g.fingerprint AS attempts_fingerprint, g.content AS attempts_content
       FROM threads t
       LEFT JOIN ai_results ar ON ar.account_id = t.account_id AND ar.thread_id = t.id
         AND ar.kind = '${TRIAGE_KIND}' AND ar.key = ''
       LEFT JOIN ai_results g ON g.account_id = t.account_id AND g.thread_id = t.id
         AND g.kind = '${TRIAGE_ATTEMPTS_KIND}' AND g.key = ''
       WHERE ${ANY_ACCOUNT} AND t.last_message_at >= $1 AND ${NOT_SNOOZED} AND ${IN_INBOX}
         AND NOT EXISTS (SELECT 1 FROM thread_categories tc
           WHERE tc.account_id = t.account_id AND tc.thread_id = t.id AND tc.category IN ('Promotions', 'Social'))
       LIMIT -1
     ) c
     WHERE c.received_last_at >= $1
       AND (c.triage_fingerprint IS NULL OR c.triage_fingerprint <> c.received_fingerprint)
       AND (c.attempts_fingerprint IS NULL OR c.attempts_fingerprint <> c.received_fingerprint
         OR CAST(c.attempts_content AS INTEGER) < $3)
     ORDER BY c.received_last_at DESC, c.id DESC
     LIMIT $2`,
    [sinceMs, limit, maxAttempts],
  );
  return rows.map(({ attempts_fingerprint, attempts_content, ...row }) => ({
    ...row,
    attempts: attempts_fingerprint === row.received_fingerprint ? Number(attempts_content) || 0 : 0,
  }));
}

export interface MessageHead {
  id: string;
  account_id: string;
  thread_id: string;
  from_address: string | null;
  from_name: string | null;
  date: number;
  /** The IMAP folder the message sits in; null for accounts read through the Gmail API. */
  imap_folder: string | null;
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
        `SELECT id, account_id, thread_id, from_address, from_name, date, imap_folder FROM messages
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

/** The IMAP folders an account keeps what the user writes in. */
export interface OwnFolders {
  drafts?: string;
  sent?: string;
}

/** Each IMAP account's Drafts and Sent folders (accounts read through the Gmail API have none). */
export async function getOwnFolders(): Promise<Map<string, OwnFolders>> {
  const db = await getDb();
  const rows = await db.select<{ account_id: string; id: string; imap_folder_path: string | null }[]>(
    `SELECT account_id, id, imap_folder_path FROM labels
     WHERE id IN ('DRAFT', 'SENT') AND imap_folder_path IS NOT NULL`,
  );
  const folders = new Map<string, OwnFolders>();
  for (const row of rows) {
    if (!row.imap_folder_path) continue;
    const entry = folders.get(row.account_id) ?? {};
    if (row.id === "DRAFT") entry.drafts = row.imap_folder_path;
    else entry.sent = row.imap_folder_path;
    folders.set(row.account_id, entry);
  }
  return folders;
}

export interface TriageResultRow {
  account_id: string;
  thread_id: string;
  /** The fingerprint the triage was saved with. */
  fingerprint: string;
  content: string;
  /** The fingerprint a triage of the thread as it is now would have. */
  received_fingerprint: string;
  message_count: number;
  last_message_at: number | null;
}

/**
 * The saved triage of the given threads with what its validity depends on
 * (the messages the thread has received) and the thread's own counters.
 * `accountId` null reads across every mail account.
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
    let accountFilter = ANY_ACCOUNT;
    if (accountId !== null) {
      params.push(accountId);
      accountFilter = `t.account_id = $${params.length}`;
    }
    const placeholders = batch.map((id) => {
      params.push(id);
      return `$${params.length}`;
    });
    // Threads first (their primary key takes the account and the id), then
    // each one's result by its own key: no pass over the whole results table.
    found.push(
      ...(await db.select<TriageResultRow[]>(
        `SELECT ar.account_id, ar.thread_id, ar.fingerprint, ar.content,
                ${RECEIVED_FINGERPRINT_SQL} AS received_fingerprint, t.message_count, t.last_message_at
         FROM threads t
         CROSS JOIN ai_results ar ON ar.account_id = t.account_id AND ar.thread_id = t.id
           AND ar.kind = '${TRIAGE_KIND}' AND ar.key = ''
         WHERE ${accountFilter} AND t.id IN (${placeholders.join(", ")})`,
        params,
      )),
    );
  }
  return found;
}

export interface PriorityRow extends DbThread {
  /** `from_name` and `from_address` are those of the newest message received. */
  triage_content: string;
  triage_fingerprint: string;
  /** When the newest message somebody else wrote arrived. */
  received_last_at: number;
  /** 1 when the thread carries the DRAFT label. */
  has_draft: number;
}

/**
 * Inbox threads that received mail since `sinceMs`, whose saved triage says
 * "high", still describes the thread and was not set aside with "Fatto"
 * since: newest first, with the sender of the newest message received.
 */
export async function getHighPriorityRows(
  accountId: string | null,
  sinceMs: number,
  limit: number,
): Promise<PriorityRow[]> {
  const db = await getDb();
  const params: unknown[] = [sinceMs, limit];
  let accountFilter = ANY_ACCOUNT;
  if (accountId !== null) {
    params.push(accountId);
    accountFilter = `t.account_id = $${params.length}`;
  }
  // Recent threads first (by the account-and-date index), each one's result
  // by its key: CROSS JOIN keeps SQLite from starting at the results table,
  // which holds every kind of result for every thread ever seen.
  return db.select<PriorityRow[]>(
    `SELECT t.*, m.from_name, m.from_address, m.date AS received_last_at,
            ar.content AS triage_content, ar.fingerprint AS triage_fingerprint,
            ${HAS_DRAFT} AS has_draft
     FROM threads t
     CROSS JOIN ai_results ar ON ar.account_id = t.account_id AND ar.thread_id = t.id
       AND ar.kind = '${TRIAGE_KIND}' AND ar.key = ''
     LEFT JOIN ai_results d ON d.account_id = t.account_id AND d.thread_id = t.id
       AND d.kind = '${PRIORITY_DISMISSED_KIND}' AND d.key = ''
     LEFT JOIN messages m ON m.rowid = (
       SELECT rm.rowid ${RECEIVED_OF_THREAD}
       ORDER BY rm.date DESC LIMIT 1)
     WHERE ${accountFilter}
       AND t.last_message_at >= $1 AND ${NOT_SNOOZED} AND ${IN_INBOX}
       AND ar.content LIKE '%"priority":"high"%'
       AND ar.fingerprint = ${RECEIVED_FINGERPRINT_SQL}
       AND (d.fingerprint IS NULL OR d.fingerprint <> ar.fingerprint)
       AND m.date >= $1
     ORDER BY m.date DESC, t.id DESC
     LIMIT $2`,
    params,
  );
}
