import { searchMessages, searchPartialMatches } from "../db/search";
import { getThreadsByKeys, getThreadLabelIds, type DbThread } from "../db/threads";
import { getDb } from "../db/connection";
import { getGmailClient } from "../gmail/tokenManager";
import { storeGmailThread } from "../gmail/sync";
import type { Account } from "@/stores/accountStore";
import type { Thread } from "@/stores/threadStore";
import { parseSearchQuery } from "./searchParser";

/**
 * Search across accounts in two passes:
 * 1. local FTS over synced headers/snippets (instant);
 * 2. server-side search for Gmail accounts (same query syntax as Gmail),
 *    whose hits are stored locally (headers only) and merged in.
 * IMAP accounts (PEC) are fully synced, so the local pass covers them.
 *
 * Both passes ask for every word. Only when neither finds anything are the
 * messages with some of the words shown instead, and the caller is told.
 */

const LOCAL_LIMIT = 300;
const SERVER_LIMIT = 50;
const PARTIAL_LIMIT = 50;

/** What a search update says about its results, besides the threads. */
export interface SearchUpdateDetails {
  /**
   * True when no message has every word searched for: the threads are the
   * ones with some of the words, best matches first.
   */
  partial: boolean;
}

const DATE_OPERATOR = /(^|\s)(after|before):\s*(\S+)/gi;
const QUOTED_LABEL = /(^|\s)label:\s*"([^"]+)"/gi;

/**
 * The query as Gmail must receive it to mean what it means in the app.
 * - Gmail reads `after:2026/12/22` as midnight Pacific time; the app means
 *   the user's midnight, so dates go as the seconds of that moment, which
 *   Gmail takes as they are.
 * - Gmail writes the spaces of a label name as hyphens.
 * Everything else is passed on untouched.
 */
export function toGmailQuery(query: string): string {
  return query
    .replace(DATE_OPERATOR, (whole: string, lead: string, name: string, value: string) => {
      const operator = name.toLowerCase() as "after" | "before";
      const timestamp = parseSearchQuery(`${operator}:${value}`)[operator];
      return timestamp === undefined ? whole : `${lead}${operator}:${Math.floor(timestamp / 1000)}`;
    })
    .replace(QUOTED_LABEL, (whole: string, lead: string, name: string) => {
      const words = name.trim().split(/\s+/);
      return words.length < 2 ? whole : `${lead}label:${words.join("-")}`;
    });
}

type Key = { accountId: string; threadId: string };

async function toThreads(rows: DbThread[]): Promise<Thread[]> {
  return Promise.all(
    rows.map(async (t) => ({
      id: t.id,
      accountId: t.account_id,
      subject: t.subject,
      snippet: t.snippet,
      lastMessageAt: t.last_message_at ?? 0,
      messageCount: t.message_count,
      isRead: t.is_read === 1,
      isStarred: t.is_starred === 1,
      isPinned: t.is_pinned === 1,
      isMuted: t.is_muted === 1,
      hasAttachments: t.has_attachments === 1,
      labelIds: await getThreadLabelIds(t.account_id, t.id),
      fromName: t.from_name,
      fromAddress: t.from_address,
      pecStatus: t.pec_status ?? null,
    })),
  );
}

async function threadExists(key: Key): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ n: number }[]>(
    "SELECT COUNT(*) AS n FROM threads WHERE account_id = $1 AND id = $2",
    [key.accountId, key.threadId],
  );
  return (rows[0]?.n ?? 0) > 0;
}

async function serverSearchGmail(accountId: string, query: string): Promise<Key[]> {
  const client = await getGmailClient(accountId);
  const res = await client.listThreads({ q: toGmailQuery(query), maxResults: SERVER_LIMIT });
  const keys = (res.threads ?? []).map((t) => ({ accountId, threadId: t.id }));
  // Bring in threads we don't have yet (older than the sync window), 5 at a time
  const missing: Key[] = [];
  for (const k of keys) if (!(await threadExists(k))) missing.push(k);
  for (let i = 0; i < missing.length; i += 5) {
    await Promise.all(
      missing.slice(i, i + 5).map((k) =>
        storeGmailThread(client, accountId, k.threadId).catch((err) =>
          console.warn(`[search] cannot store thread ${k.threadId}:`, err),
        ),
      ),
    );
  }
  return keys;
}

/**
 * Run a search; `onUpdate` is called with the local results first, then again
 * with server hits merged in. Returns a cancel function.
 */
export function runUnifiedSearch(
  query: string,
  accounts: Account[],
  onUpdate: (threads: Thread[], pending: boolean, details: SearchUpdateDetails) => void,
): () => void {
  let cancelled = false;
  let partial = false;
  const keys = new Map<string, Key>();
  const keyOf = (k: Key) => `${k.accountId}:${k.threadId}`;
  const add = (k: Key) => keys.set(keyOf(k), k);

  const publish = async (pending: boolean) => {
    const rows = await getThreadsByKeys([...keys.values()]);
    if (partial) {
      // Partial matches keep the order of the search (best first), not the order of their dates.
      const place = new Map([...keys.keys()].map((key, index) => [key, index]));
      const placeOf = (t: DbThread) => place.get(keyOf({ accountId: t.account_id, threadId: t.id })) ?? 0;
      rows.sort((a, b) => placeOf(a) - placeOf(b));
    }
    if (!cancelled) onUpdate(await toThreads(rows), pending, { partial });
  };

  (async () => {
    const accountIds = new Set(accounts.map((a) => a.id));
    const scope = accounts.length === 1 ? accounts[0]!.id : undefined;
    try {
      const hits = await searchMessages(query, scope, LOCAL_LIMIT);
      for (const h of hits) if (accountIds.has(h.account_id)) add({ accountId: h.account_id, threadId: h.thread_id });
    } catch (err) {
      console.warn("[search] local search failed:", err);
    }
    if (cancelled) return;

    // Nothing has every word, here or on the server: the messages with some of them.
    const addPartialMatches = async () => {
      try {
        const hits = await searchPartialMatches(query, scope, PARTIAL_LIMIT);
        for (const h of hits) if (accountIds.has(h.account_id)) add({ accountId: h.account_id, threadId: h.thread_id });
        partial = keys.size > 0;
      } catch (err) {
        console.warn("[search] partial search failed:", err);
      }
    };

    const gmail = accounts.filter((a) => a.provider === "gmail_api");
    if (gmail.length === 0) {
      if (keys.size === 0) await addPartialMatches();
      if (cancelled) return;
      await publish(false);
      return;
    }
    await publish(true);

    const server = await Promise.allSettled(gmail.map((a) => serverSearchGmail(a.id, query)));
    if (cancelled) return;
    for (const r of server) {
      if (r.status === "fulfilled") r.value.forEach(add);
      else console.warn("[search] server search failed:", r.reason);
    }
    if (keys.size === 0) await addPartialMatches();
    if (cancelled) return;
    await publish(false);
  })().catch((err) => console.warn("[search] failed:", err));

  return () => {
    cancelled = true;
  };
}
