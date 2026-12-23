import { getDb } from "./connection";

/**
 * AI output kept per thread. `accountId` is the MAIL account and `threadId`
 * a thread that exists in the database: the rows are deleted with their
 * thread (and so with the mail account), and writing one for a thread that
 * is not there fails. A row is valid only while the fingerprint the caller
 * computes for the thread equals the stored one, so results refresh by
 * themselves when new messages arrive.
 */
export interface AiResult {
  content: string;
  model: string | null;
  /** Milliseconds since the epoch. */
  createdAt: number;
}

interface AiResultRow {
  account_id: string;
  thread_id: string;
  fingerprint: string;
  content: string;
  model: string | null;
  created_at: number;
}

/** SQLite accepts 999 bound parameters per statement in older builds. */
const BATCH_SIZE = 500;

export async function getAiResult(
  accountId: string,
  threadId: string,
  kind: string,
  key = "",
  fingerprint?: string,
): Promise<AiResult | null> {
  const db = await getDb();
  const rows = await db.select<AiResultRow[]>(
    `SELECT account_id, thread_id, fingerprint, content, model, created_at FROM ai_results
     WHERE account_id = $1 AND thread_id = $2 AND kind = $3 AND key = $4`,
    [accountId, threadId, kind, key],
  );
  const row = rows[0];
  if (!row) return null;
  if (fingerprint !== undefined && row.fingerprint !== fingerprint) return null;
  return { content: row.content, model: row.model, createdAt: row.created_at };
}

/**
 * Results of one kind (default key) for many threads at once, for lists.
 * `accountId` null reads across every mail account (unified views). The
 * caller compares the returned fingerprint with the thread's current one.
 */
export async function getAiResultsForThreads(
  accountId: string | null,
  threadIds: string[],
  kind: string,
): Promise<Map<string, { content: string; fingerprint: string; accountId: string }>> {
  const results = new Map<string, { content: string; fingerprint: string; accountId: string }>();
  if (threadIds.length === 0) return results;
  const db = await getDb();

  for (let start = 0; start < threadIds.length; start += BATCH_SIZE) {
    const batch = threadIds.slice(start, start + BATCH_SIZE);
    const params: unknown[] = [kind];
    let accountFilter = "";
    if (accountId !== null) {
      params.push(accountId);
      accountFilter = ` AND account_id = $${params.length}`;
    }
    const placeholders = batch.map((id) => {
      params.push(id);
      return `$${params.length}`;
    });
    const rows = await db.select<AiResultRow[]>(
      `SELECT account_id, thread_id, fingerprint, content, model, created_at FROM ai_results
       WHERE kind = $1 AND key = ''${accountFilter} AND thread_id IN (${placeholders.join(", ")})`,
      params,
    );
    for (const row of rows) {
      results.set(row.thread_id, {
        content: row.content,
        fingerprint: row.fingerprint,
        accountId: row.account_id,
      });
    }
  }
  return results;
}

export async function setAiResult(
  accountId: string,
  threadId: string,
  kind: string,
  content: string,
  opts: { key?: string; fingerprint?: string; model?: string } = {},
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO ai_results (account_id, thread_id, kind, key, fingerprint, content, model, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT(account_id, thread_id, kind, key) DO UPDATE SET
       fingerprint = $5, content = $6, model = $7, created_at = $8`,
    [accountId, threadId, kind, opts.key ?? "", opts.fingerprint ?? "", content, opts.model ?? null, Date.now()],
  );
}

/** Without `key`, every row of that kind for the thread is removed. */
export async function deleteAiResult(
  accountId: string,
  threadId: string,
  kind: string,
  key?: string,
): Promise<void> {
  const db = await getDb();
  if (key === undefined) {
    await db.execute(
      "DELETE FROM ai_results WHERE account_id = $1 AND thread_id = $2 AND kind = $3",
      [accountId, threadId, kind],
    );
    return;
  }
  await db.execute(
    "DELETE FROM ai_results WHERE account_id = $1 AND thread_id = $2 AND kind = $3 AND key = $4",
    [accountId, threadId, kind, key],
  );
}

/** A message as far as a fingerprint cares: its id, and whether its text is there. */
export interface FingerprintMessage {
  id: string;
  body_html?: string | null;
  body_text?: string | null;
  body_cached?: number | boolean | null;
}

/** A message whose text was never downloaded (only its preview is known). */
function lacksBody(message: FingerprintMessage): boolean {
  if (!("body_cached" in message)) return false;
  return !message.body_cached && message.body_html == null && message.body_text == null;
}

/**
 * What a result was computed from. The two input shapes give fingerprints in
 * separate namespaces: a feature must always use the same shape for the same
 * result kind (message lists in the thread view, counters in the thread list).
 *
 * For a message list the fingerprint also says how many messages had no text
 * yet (a failed download leaves only the preview): a result computed from
 * previews stops being valid as soon as the full text is there.
 */
export function threadFingerprint(
  input: FingerprintMessage[] | { messageCount: number; lastMessageAt: number | null },
): string {
  if (Array.isArray(input)) {
    const base = `m${input.length}:${input[input.length - 1]?.id ?? ""}`;
    const withoutBody = input.filter(lacksBody).length;
    return withoutBody > 0 ? `${base}:nb${withoutBody}` : base;
  }
  return `t${input.messageCount}:${input.lastMessageAt ?? 0}`;
}

/**
 * Keeps a result for later, without letting a failed write take away an
 * answer the model already gave (the thread may have been deleted meanwhile).
 */
export async function saveAiResult(
  accountId: string,
  threadId: string,
  kind: string,
  content: string,
  opts: { key?: string; fingerprint?: string; model?: string } = {},
): Promise<void> {
  try {
    await setAiResult(accountId, threadId, kind, content, opts);
  } catch (err) {
    console.warn(`[ai] Could not save the ${kind} result:`, err instanceof Error ? err.name : "error");
  }
}
