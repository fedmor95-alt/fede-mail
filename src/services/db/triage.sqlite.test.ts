// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});
vi.mock("@/services/ai/router", () => ({ runAiJson: vi.fn(), getBackgroundBudget: vi.fn() }));
vi.mock("@/services/ai/features", () => ({ isAiFeatureUsable: vi.fn() }));

import { getDb } from "@/services/db/connection";
import { runMigrations } from "./migrations";
import { setAiResult, threadFingerprint } from "./aiResults";
import {
  getHighPriorityRows,
  getMessageHeadsForThreads,
  getOwnAddresses,
  getOwnFolders,
  getTriageCandidates,
  getTriageRowsForThreads,
} from "./triage";
import {
  dismissPriorityThread,
  getPriorityThreads,
  getTriageForThreads,
  resetTriageState,
  runTriage,
  triageKey,
} from "@/services/ai/triage";
import { getBackgroundBudget, runAiJson } from "@/services/ai/router";
import { isAiFeatureUsable } from "@/services/ai/features";
import type { AiRunRequest, AiTask } from "@/services/ai/router";

/**
 * The triage queries run by a real SQLite (the one built into Node) on a
 * database in memory, with the app's own schema: what a join, a LIKE or a
 * fingerprint built from stored numbers really gives cannot be seen on a fake.
 */
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): { all(...params: unknown[]): unknown[]; run(...params: unknown[]): { changes: number | bigint } };
}

const sqlite = process.getBuiltinModule("node:sqlite") as unknown as {
  DatabaseSync: new (path: string) => SqliteDatabase;
};

function positional(sql: string): string {
  return sql.replace(/\$(\d+)/g, "?$1");
}

/** Every query the code under test ran, to look at how SQLite carries it out. */
let selects: { sql: string; params: unknown[] }[] = [];
let raw: SqliteDatabase;

function openDatabase() {
  raw = new sqlite.DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  selects = [];
  return {
    select: async (sql: string, params: unknown[] = []) => {
      selects.push({ sql, params });
      return raw.prepare(positional(sql)).all(...params);
    },
    execute: async (sql: string, params: unknown[] = []) => {
      if (params.length === 0) {
        raw.exec(sql);
        return { rowsAffected: 0 };
      }
      return { rowsAffected: Number(raw.prepare(positional(sql)).run(...params).changes) };
    },
  };
}

const NOW = new Date(2026, 11, 23, 9, 0).getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function addAccount(id: string, email: string) {
  await (await getDb()).execute("INSERT INTO accounts (id, email) VALUES ($1, $2)", [id, email]);
}

interface ThreadSeed {
  accountId?: string;
  lastMessageAt?: number;
  messageCount?: number;
  isRead?: boolean;
  labels?: string[];
  snoozed?: boolean;
  category?: string;
  subject?: string;
  snippet?: string;
}

async function addThread(id: string, seed: ThreadSeed = {}) {
  const db = await getDb();
  const accountId = seed.accountId ?? "acc1";
  await db.execute(
    `INSERT INTO threads (id, account_id, subject, snippet, last_message_at, message_count, is_read, is_snoozed)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      accountId,
      seed.subject ?? `Oggetto ${id}`,
      seed.snippet ?? `Anteprima ${id}`,
      seed.lastMessageAt ?? NOW - HOUR,
      seed.messageCount ?? 1,
      seed.isRead ? 1 : 0,
      seed.snoozed ? 1 : 0,
    ],
  );
  for (const label of seed.labels ?? ["INBOX"]) {
    await db.execute("INSERT INTO thread_labels (thread_id, account_id, label_id) VALUES ($1, $2, $3)", [id, accountId, label]);
  }
  if (seed.category) {
    await db.execute("INSERT INTO thread_categories (account_id, thread_id, category) VALUES ($1, $2, $3)", [accountId, id, seed.category]);
  }
}

async function addMessage(
  id: string,
  threadId: string,
  seed: { accountId?: string; from?: string; fromName?: string | null; date?: number; bodyText?: string | null; snippet?: string; folder?: string } = {},
) {
  await (await getDb()).execute(
    `INSERT INTO messages (id, account_id, thread_id, from_address, from_name, date, body_text, snippet, body_cached, imap_folder)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      seed.accountId ?? "acc1",
      threadId,
      seed.from ?? "anna@studio.it",
      seed.fromName ?? null,
      seed.date ?? NOW - HOUR,
      seed.bodyText ?? null,
      seed.snippet ?? "Anteprima del messaggio",
      seed.bodyText ? 1 : 0,
      seed.folder ?? null,
    ],
  );
}

/** A thread with the one message it received (`<id>-m1`), as most inbox mail is. */
async function addMail(id: string, seed: ThreadSeed & { from?: string; fromName?: string; bodyText?: string } = {}) {
  await addThread(id, seed);
  await addMessage(`${id}-m1`, id, {
    accountId: seed.accountId,
    date: seed.lastMessageAt ?? NOW - HOUR,
    from: seed.from,
    fromName: seed.fromName,
    bodyText: seed.bodyText,
  });
}

/** One more message stored in a thread, as a sync does it: the thread's counters follow. */
async function arrives(
  id: string,
  threadId: string,
  seed: Parameters<typeof addMessage>[2] & { draft?: boolean } = {},
) {
  const db = await getDb();
  const accountId = seed.accountId ?? "acc1";
  await addMessage(id, threadId, seed);
  await db.execute(
    "UPDATE threads SET message_count = message_count + 1, last_message_at = MAX(last_message_at, $1) WHERE account_id = $2 AND id = $3",
    [seed.date ?? NOW - HOUR, accountId, threadId],
  );
  if (seed.draft) {
    await db.execute("INSERT OR IGNORE INTO thread_labels (thread_id, account_id, label_id) VALUES ($1, $2, 'DRAFT')", [threadId, accountId]);
  }
}

/** An IMAP account's Drafts and Sent folders, as the folder sync stores them. */
async function addImapFolders(accountId: string, drafts: string, sent: string) {
  const db = await getDb();
  await db.execute("INSERT INTO labels (id, account_id, name, type, imap_folder_path) VALUES ('DRAFT', $1, 'Bozze', 'system', $2)", [accountId, drafts]);
  await db.execute("INSERT INTO labels (id, account_id, name, type, imap_folder_path) VALUES ('SENT', $1, 'Inviata', 'system', $2)", [accountId, sent]);
}

/** How SQLite carries out the last query that was run: one line per step. */
function planOfLastSelect(): string[] {
  const last = selects[selects.length - 1]!;
  const rows = raw.prepare(`EXPLAIN QUERY PLAN ${positional(last.sql)}`).all(...last.params) as { detail: string }[];
  return rows.map((row) => row.detail);
}

/** What the fake model says about each thread number it is shown. */
function modelSays(write: (number: number, block: string) => Record<string, unknown> | null) {
  vi.mocked(runAiJson).mockImplementation((async (_task: AiTask, req: AiRunRequest, validate: (v: unknown) => unknown) => {
    const messages = typeof req.messages === "function" ? req.messages({ maxInputChars: 120_000 }) : req.messages;
    const content = messages[0]?.content ?? "";
    const blocks = content.split("\n---\n");
    const threads = blocks.flatMap((block) => {
      const number = Number(/ID: (\d+)/.exec(block)?.[1]);
      const item = write(number, block);
      return item ? [{ id: number, ...item }] : [];
    });
    const value = validate({ threads });
    if (value === null) throw new Error("unusable answer");
    return { value, servedBy: { accountId: "ai1", label: "Locale", kind: "ollama", model: "qwen3" }, attempts: [] };
  }) as unknown as typeof runAiJson);
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetTriageState();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.mocked(getDb).mockResolvedValue(openDatabase() as unknown as Awaited<ReturnType<typeof getDb>>);
  await runMigrations();
  await addAccount("acc1", "Io@Example.com");
  vi.mocked(isAiFeatureUsable).mockResolvedValue(true);
  vi.mocked(getBackgroundBudget).mockResolvedValue({ used: 0, cap: 400, remaining: 400 });
});

const high = '{"summary":"Chiede una risposta","priority":"high","reason":"reply_needed"}';
const normal = '{"summary":"Per conoscenza","priority":"normal","reason":"none"}';

describe("triage queries on a real SQLite database", () => {
  describe("getTriageCandidates", () => {
    it("lists inbox threads that received mail since the given time, newest first, with the fingerprint of what they received", async () => {
      await addMail("vecchio", { lastMessageAt: NOW - 20 * DAY });
      await addMail("ieri", { lastMessageAt: NOW - DAY });
      await addMail("oggi", { lastMessageAt: NOW - 2 * HOUR, isRead: true });
      await arrives("oggi-m2", "oggi", { date: NOW - HOUR });
      await setAiResult("acc1", "oggi", "summary", "altro tipo", { fingerprint: "m3:x" });

      const rows = await getTriageCandidates(NOW - 14 * DAY, 200, 2);

      expect(rows.map((r) => [r.id, r.received_fingerprint])).toEqual([
        ["oggi", `t2:${NOW - HOUR}`],
        ["ieri", `t1:${NOW - DAY}`],
      ]);
      expect(rows[0]).toEqual({
        id: "oggi",
        account_id: "acc1",
        subject: "Oggetto oggi",
        snippet: "Anteprima oggi",
        message_count: 2,
        last_message_at: NOW - HOUR,
        is_read: 1,
        has_draft: 0,
        received_last_at: NOW - HOUR,
        received_fingerprint: `t2:${NOW - HOUR}`,
        attempts: 0,
      });
    });

    it("writes the fingerprint exactly as threadFingerprint does", async () => {
      await addMail("t1", { lastMessageAt: NOW - 3 * HOUR });
      await arrives("t1-m2", "t1", { date: NOW - 2 * HOUR });
      await arrives("t1-m3", "t1", { date: NOW - HOUR, from: "io@example.com" });

      const [row] = await getTriageCandidates(0, 10, 2);

      expect(row?.received_fingerprint).toBe(threadFingerprint({ messageCount: 2, lastMessageAt: NOW - 2 * HOUR }));
    });

    it("leaves out archived and snoozed threads and the Promotions and Social categories", async () => {
      await addMail("archiviato", { labels: ["SENT"] });
      await addMail("posticipato", { snoozed: true });
      await addMail("promo", { category: "Promotions" });
      await addMail("social", { category: "Social" });
      await addMail("aggiornamento", { category: "Updates", lastMessageAt: NOW - 2 * HOUR });
      await addMail("newsletter", { category: "Newsletters", lastMessageAt: NOW - 3 * HOUR });
      await addMail("principale", { category: "Primary", lastMessageAt: NOW - 4 * HOUR });
      await addMail("senza-categoria", { lastMessageAt: NOW - 5 * HOUR });

      const rows = await getTriageCandidates(NOW - 14 * DAY, 200, 2);

      expect(rows.map((r) => r.id)).toEqual(["aggiornamento", "newsletter", "principale", "senza-categoria"]);
    });

    it("leaves out a thread whose triage still describes what it received, until it receives more", async () => {
      await addMail("fatto", { lastMessageAt: NOW - HOUR });
      await addMail("da-fare", { lastMessageAt: NOW - 2 * HOUR });
      await setAiResult("acc1", "fatto", "triage", normal, { fingerprint: `t1:${NOW - HOUR}` });

      expect((await getTriageCandidates(0, 200, 2)).map((r) => r.id)).toEqual(["da-fare"]);

      await arrives("fatto-m2", "fatto", { date: NOW });

      expect((await getTriageCandidates(0, 200, 2)).map((r) => r.id)).toEqual(["fatto", "da-fare"]);
    });

    it("does not take what the user writes in a thread for new mail: a Gmail draft, a reply, a message from an alias", async () => {
      await (await getDb()).execute("INSERT INTO send_as_aliases (id, account_id, email) VALUES ($1, $2, $3)", ["al1", "acc1", "Vendite@Example.com"]);
      await addMail("t1", { lastMessageAt: NOW - 5 * HOUR });
      await setAiResult("acc1", "t1", "triage", normal, { fingerprint: `t1:${NOW - 5 * HOUR}` });

      // Gmail stores the draft of a reply as one more message of the thread, again at every save.
      await arrives("bozza-1", "t1", { date: NOW - 4 * HOUR, from: "io@example.com", draft: true });
      expect(await getTriageCandidates(0, 200, 2)).toEqual([]);
      await arrives("bozza-2", "t1", { date: NOW - 3 * HOUR, from: " IO@example.com ", draft: true });
      expect(await getTriageCandidates(0, 200, 2)).toEqual([]);
      await arrives("risposta", "t1", { date: NOW - 2 * HOUR, from: "vendite@example.com" });
      expect(await getTriageCandidates(0, 200, 2)).toEqual([]);

      // The thread did change (five messages now); what it received did not.
      const [row] = await getTriageRowsForThreads("acc1", ["t1"]);
      expect(row).toMatchObject({ message_count: 4, last_message_at: NOW - 2 * HOUR, received_fingerprint: `t1:${NOW - 5 * HOUR}` });
    });

    it("knows the drafts and the sent mail of an IMAP account by their folder", async () => {
      await addImapFolders("acc1", "Bozze", "Posta inviata");
      await addThread("t1", { lastMessageAt: NOW - 5 * HOUR });
      await addMessage("t1-m1", "t1", { date: NOW - 5 * HOUR, folder: "INBOX" });
      await setAiResult("acc1", "t1", "triage", normal, { fingerprint: `t1:${NOW - 5 * HOUR}` });

      // Written from an address the app does not know as the user's: only the folder tells.
      await arrives("bozza", "t1", { date: NOW - 4 * HOUR, from: "altro-nome@altrove.it", folder: "Bozze", draft: true });
      await arrives("inviata", "t1", { date: NOW - 3 * HOUR, from: "altro-nome@altrove.it", folder: "Posta inviata" });
      expect(await getTriageCandidates(0, 200, 2)).toEqual([]);

      await arrives("nuova", "t1", { date: NOW - HOUR, from: "altro-nome@altrove.it", folder: "INBOX" });
      const rows = await getTriageCandidates(0, 200, 2);
      expect(rows.map((r) => [r.id, r.received_fingerprint, r.has_draft])).toEqual([["t1", `t2:${NOW - HOUR}`, 1]]);

      expect(await getOwnFolders()).toEqual(new Map([["acc1", { drafts: "Bozze", sent: "Posta inviata" }]]));
    });

    it("goes by when mail was received, not by when the user last wrote", async () => {
      await addMail("vecchia", { lastMessageAt: NOW - 20 * DAY });
      await arrives("bozza", "vecchia", { date: NOW - HOUR, from: "io@example.com", draft: true });
      await addThread("solo-mia", { lastMessageAt: NOW - HOUR });
      await addMessage("solo-mia-m1", "solo-mia", { from: "io@example.com" });

      // Neither received anything in the last 14 days.
      expect(await getTriageCandidates(NOW - 14 * DAY, 200, 2)).toEqual([]);
    });

    it("leaves out a thread the model already failed on, as often as allowed, while it is unchanged", async () => {
      await addMail("due-volte", { lastMessageAt: NOW - HOUR });
      await addMail("una-volta", { lastMessageAt: NOW - 2 * HOUR });
      await addMail("prima-di-cambiare", { lastMessageAt: NOW - 3 * HOUR });
      await setAiResult("acc1", "due-volte", "triage_attempts", "2", { fingerprint: `t1:${NOW - HOUR}` });
      await setAiResult("acc1", "una-volta", "triage_attempts", "1", { fingerprint: `t1:${NOW - 2 * HOUR}` });
      await setAiResult("acc1", "prima-di-cambiare", "triage_attempts", "2", { fingerprint: `t1:${NOW - 9 * HOUR}` });

      const rows = await getTriageCandidates(0, 200, 2);

      expect(rows.map((r) => [r.id, r.attempts])).toEqual([
        ["una-volta", 1],
        ["prima-di-cambiare", 0],
      ]);
    });

    it("finds what is left to do behind thousands of threads already done, once each", async () => {
      // 2300 recent threads with a valid triage, then 12 older ones without.
      raw.exec("BEGIN");
      const thread = raw.prepare("INSERT INTO threads (id, account_id, subject, last_message_at, message_count) VALUES (?1, 'acc1', 'x', ?2, 1)");
      const label = raw.prepare("INSERT INTO thread_labels (thread_id, account_id, label_id) VALUES (?1, 'acc1', 'INBOX')");
      const message = raw.prepare("INSERT INTO messages (id, account_id, thread_id, from_address, date) VALUES (?1, 'acc1', ?2, 'anna@studio.it', ?3)");
      const result = raw.prepare("INSERT INTO ai_results (account_id, thread_id, kind, key, content, fingerprint, created_at) VALUES ('acc1', ?1, 'triage', '', '{}', ?2, 0)");
      for (let i = 0; i < 2312; i++) {
        const date = NOW - i * 60_000;
        thread.run(`t${i}`, date);
        label.run(`t${i}`);
        message.run(`m${i}`, `t${i}`, date);
        if (i < 2300) result.run(`t${i}`, `t1:${date}`);
      }
      raw.exec("COMMIT");
      selects = [];

      const rows = await getTriageCandidates(NOW - 14 * DAY, 30, 2);

      expect(rows.map((r) => r.id)).toEqual(Array.from({ length: 12 }, (_, i) => `t${2300 + i}`));
      // One query, which walks the recent threads by the date index and never the whole table.
      expect(selects).toHaveLength(1);
      const plan = planOfLastSelect();
      expect(plan.some((step) => /^SEARCH t USING INDEX idx_threads_date/.test(step))).toBe(true);
      expect(plan.filter((step) => /^SCAN (t|ar|g)\b/.test(step))).toEqual([]);
    });

    it("covers every mail account", async () => {
      await addAccount("acc2", "altro@example.com");
      await addMail("stesso", { accountId: "acc1" });
      await addMail("stesso", { accountId: "acc2", lastMessageAt: NOW - 2 * HOUR });
      await addMail("fatto", { accountId: "acc2", lastMessageAt: NOW - 3 * HOUR });
      await setAiResult("acc2", "fatto", "triage", normal, { fingerprint: `t1:${NOW - 3 * HOUR}` });
      // A message from the other account's address is mail received like any other.
      await arrives("stesso-m2", "stesso", { accountId: "acc2", date: NOW - 30 * 60_000, from: "io@example.com" });

      const rows = await getTriageCandidates(0, 200, 2);

      expect(rows.map((r) => [r.account_id, r.id, r.received_fingerprint])).toEqual([
        ["acc2", "stesso", `t2:${NOW - 30 * 60_000}`],
        ["acc1", "stesso", `t1:${NOW - HOUR}`],
      ]);
    });
  });

  it("getMessageHeadsForThreads gives who wrote each message, oldest first, for one account", async () => {
    await addAccount("acc2", "altro@example.com");
    await addThread("t1", { messageCount: 2 });
    await addThread("t2");
    await addThread("t1", { accountId: "acc2" });
    await addMessage("m2", "t1", { date: NOW - HOUR, from: "io@example.com", fromName: "Io", folder: "Bozze" });
    await addMessage("m1", "t1", { date: NOW - 2 * HOUR, fromName: "Anna" });
    await addMessage("m3", "t2", { date: NOW - 3 * HOUR });
    await addMessage("mx", "t1", { accountId: "acc2" });

    const heads = await getMessageHeadsForThreads("acc1", ["t1", "t2"]);

    expect(heads.map((h) => h.id)).toEqual(["m3", "m1", "m2"]);
    expect(heads[1]).toEqual({ id: "m1", account_id: "acc1", thread_id: "t1", from_address: "anna@studio.it", from_name: "Anna", date: NOW - 2 * HOUR, imap_folder: null });
    expect(heads[2]?.imap_folder).toBe("Bozze");
    expect(await getMessageHeadsForThreads("acc1", [])).toEqual([]);
  });

  it("getOwnAddresses gives each account its address and its aliases, in lower case", async () => {
    await addAccount("acc2", "altro@example.com");
    await (await getDb()).execute("INSERT INTO send_as_aliases (id, account_id, email) VALUES ($1, $2, $3)", ["al1", "acc1", "Vendite@Example.com"]);

    const own = await getOwnAddresses();

    expect([...(own.get("acc1") ?? [])].sort()).toEqual(["io@example.com", "vendite@example.com"]);
    expect([...(own.get("acc2") ?? [])]).toEqual(["altro@example.com"]);
  });

  it("getTriageRowsForThreads joins each result with its thread's counters and what the thread received", async () => {
    await addAccount("acc2", "altro@example.com");
    await addMail("t1", { lastMessageAt: 5000 });
    await arrives("t1-m2", "t1", { date: 6000, from: "io@example.com" });
    await addMail("t2");
    await addMail("t1", { accountId: "acc2", lastMessageAt: 7000 });
    await setAiResult("acc1", "t1", "triage", "uno", { fingerprint: "t1:5000" });
    await setAiResult("acc1", "t1", "summary", "altro tipo");
    await setAiResult("acc2", "t1", "triage", "due", { fingerprint: "t1:7000" });

    expect(await getTriageRowsForThreads("acc1", ["t1", "t2", "manca"])).toEqual([
      { account_id: "acc1", thread_id: "t1", fingerprint: "t1:5000", content: "uno", received_fingerprint: "t1:5000", message_count: 2, last_message_at: 6000 },
    ]);
    const everywhere = await getTriageRowsForThreads(null, ["t1"]);
    expect(everywhere.map((r) => r.account_id).sort()).toEqual(["acc1", "acc2"]);
    // Threads by their key, each one's result by its own: the results table is never walked.
    expect(planOfLastSelect().filter((step) => /^SCAN (t|ar)\b/.test(step))).toEqual([]);
    expect(await getTriageRowsForThreads(null, [])).toEqual([]);
  });

  describe("getHighPriorityRows", () => {
    it("gives high-priority inbox threads since the given time with the sender of the newest mail received", async () => {
      await addMail("alta", { lastMessageAt: NOW - 3 * HOUR, fromName: "Prima" });
      await arrives("alta-m2", "alta", { date: NOW - 2 * HOUR, fromName: "Anna Bianchi", from: "anna@studio.it" });
      await arrives("alta-m3", "alta", { date: NOW - HOUR, fromName: "Io", from: "io@example.com", draft: true });
      await setAiResult("acc1", "alta", "triage", high, { fingerprint: `t2:${NOW - 2 * HOUR}` });
      await addMail("normale", { lastMessageAt: NOW - 2 * HOUR });
      await setAiResult("acc1", "normale", "triage", normal, { fingerprint: `t1:${NOW - 2 * HOUR}` });
      await addMail("vecchia", { lastMessageAt: NOW - 8 * DAY });
      await setAiResult("acc1", "vecchia", "triage", high, { fingerprint: `t1:${NOW - 8 * DAY}` });
      await addMail("archiviata", { labels: [] });
      await setAiResult("acc1", "archiviata", "triage", high, { fingerprint: `t1:${NOW - HOUR}` });
      await addMail("posticipata", { snoozed: true });
      await setAiResult("acc1", "posticipata", "triage", high, { fingerprint: `t1:${NOW - HOUR}` });
      await addMail("senza-triage");

      const rows = await getHighPriorityRows(null, NOW - 7 * DAY, 100);

      expect(rows.map((r) => r.id)).toEqual(["alta"]);
      expect(rows[0]).toMatchObject({
        account_id: "acc1",
        subject: "Oggetto alta",
        message_count: 3,
        last_message_at: NOW - HOUR,
        is_read: 0,
        from_name: "Anna Bianchi",
        from_address: "anna@studio.it",
        received_last_at: NOW - 2 * HOUR,
        has_draft: 1,
        triage_content: high,
        triage_fingerprint: `t2:${NOW - 2 * HOUR}`,
      });
    });

    it("leaves out a triage older than the last mail received, and a thread set aside since", async () => {
      await addMail("scaduta", { lastMessageAt: NOW - 3 * HOUR });
      await setAiResult("acc1", "scaduta", "triage", high, { fingerprint: `t1:${NOW - 3 * HOUR}` });
      await arrives("scaduta-m2", "scaduta", { date: NOW - HOUR });
      await addMail("messa-da-parte", { lastMessageAt: NOW - 2 * HOUR });
      await setAiResult("acc1", "messa-da-parte", "triage", high, { fingerprint: `t1:${NOW - 2 * HOUR}` });
      await setAiResult("acc1", "messa-da-parte", "priority_dismissed", "1", { fingerprint: `t1:${NOW - 2 * HOUR}` });
      await addMail("tornata", { lastMessageAt: NOW - 5 * HOUR });
      await arrives("tornata-m2", "tornata", { date: NOW - 4 * HOUR });
      await setAiResult("acc1", "tornata", "triage", high, { fingerprint: `t2:${NOW - 4 * HOUR}` });
      await setAiResult("acc1", "tornata", "priority_dismissed", "1", { fingerprint: `t1:${NOW - 5 * HOUR}` });

      expect((await getHighPriorityRows(null, 0, 100)).map((r) => r.id)).toEqual(["tornata"]);
    });

    it("can be limited to one account and to a number of rows, without walking the whole results table", async () => {
      await addAccount("acc2", "altro@example.com");
      await addMail("t1");
      await addMail("t2", { accountId: "acc2", lastMessageAt: NOW - 2 * HOUR });
      await setAiResult("acc1", "t1", "triage", high, { fingerprint: `t1:${NOW - HOUR}` });
      await setAiResult("acc2", "t2", "triage", high, { fingerprint: `t1:${NOW - 2 * HOUR}` });

      expect((await getHighPriorityRows(null, 0, 100)).map((r) => r.id)).toEqual(["t1", "t2"]);
      const everyAccount = planOfLastSelect();
      expect((await getHighPriorityRows("acc2", 0, 100)).map((r) => r.id)).toEqual(["t2"]);
      const oneAccount = planOfLastSelect();
      expect(await getHighPriorityRows(null, 0, 1)).toHaveLength(1);

      for (const plan of [everyAccount, oneAccount]) {
        expect(plan.some((step) => /^SEARCH t USING INDEX idx_threads_date/.test(step))).toBe(true);
        expect(plan.filter((step) => /^SCAN (t|ar|d)\b/.test(step))).toEqual([]);
      }
    });
  });
});

describe("triage from the run to the list, on a real database", () => {
  it("triages once, shows the result while the thread is unchanged, and again after a new message", async () => {
    await addMail("t1", { lastMessageAt: NOW - HOUR, bodyText: "Mi manda il preventivo entro venerdì?", fromName: "Anna" });
    modelSays(() => ({ summary: "Anna chiede il preventivo entro venerdì", priority: "high", reason: "deadline", deadline: "2026-12-25" }));

    expect(await runTriage(NOW)).toMatchObject({ status: "done", processed: 1 });
    expect(await runTriage(NOW)).toMatchObject({ status: "idle" });
    expect(runAiJson).toHaveBeenCalledTimes(1);

    const entries = await getTriageForThreads(null, ["t1"]);
    expect(entries.get(triageKey("acc1", "t1"))).toEqual({
      accountId: "acc1",
      threadId: "t1",
      fingerprint: `t1:${NOW - HOUR}`,
      threadState: `t1:${NOW - HOUR}`,
      summary: "Anna chiede il preventivo entro venerdì",
      priority: "high",
      reason: "deadline",
      deadline: "2026-12-25",
    });

    // A new message arrives: the saved line no longer describes the thread.
    await arrives("m2", "t1", { date: NOW, bodyText: "Anzi, mi serve per giovedì." });

    expect((await getTriageForThreads(null, ["t1"])).size).toBe(0);
    expect(await runTriage(NOW)).toMatchObject({ status: "done", processed: 1 });
    expect(runAiJson).toHaveBeenCalledTimes(2);
    expect((await getTriageForThreads("acc1", ["t1"])).get(triageKey("acc1", "t1"))?.fingerprint).toBe(`t2:${NOW}`);
  });

  it("asks the model once about a thread the user is drafting a reply to, however often the draft is saved", async () => {
    await addMail("t1", { lastMessageAt: NOW - 3 * HOUR, bodyText: "Mi risponde entro oggi?", fromName: "Anna", isRead: true });
    let shown = "";
    modelSays((_n, block) => {
      shown = block;
      return { summary: "Anna chiede una risposta entro oggi", priority: "high", reason: "reply_needed" };
    });
    await runTriage(NOW);

    // Each save of the draft reaches the database the way Gmail's sync stores
    // it: the old draft message is gone, a new one is in the thread, later.
    const db = await getDb();
    for (let save = 1; save <= 5; save++) {
      await db.execute("DELETE FROM messages WHERE id LIKE 'bozza-%'");
      await db.execute("UPDATE threads SET message_count = 1 WHERE id = 't1'");
      await arrives(`bozza-${save}`, "t1", { date: NOW - 2 * HOUR + save * 60_000, from: "io@example.com", bodyText: "Buongiorno Anna, ".repeat(save), draft: true });
      expect(await runTriage(NOW)).toMatchObject({ status: "idle", batches: 0 });
    }

    expect(runAiJson).toHaveBeenCalledTimes(1);
    expect(shown).toContain("Text: Mi risponde entro oggi?");
    // The one-line summary is still the thread's, and the thread still waits for the answer.
    expect((await getTriageForThreads("acc1", ["t1"])).get(triageKey("acc1", "t1"))).toMatchObject({
      summary: "Anna chiede una risposta entro oggi",
      fingerprint: `t1:${NOW - 3 * HOUR}`,
      threadState: `t2:${NOW - 2 * HOUR + 5 * 60_000}`,
    });
    const waiting = await getPriorityThreads(null, 5, NOW);
    expect(waiting.map((i) => i.thread.id)).toEqual(["t1"]);
    expect(waiting[0]?.thread).toMatchObject({ fromName: "Anna", fromAddress: "anna@studio.it", messageCount: 2 });

    // The reply is sent (the draft is gone, the sent message is in the thread): nothing waits any more.
    await db.execute("DELETE FROM messages WHERE id LIKE 'bozza-%'");
    await db.execute("DELETE FROM thread_labels WHERE thread_id = 't1' AND label_id = 'DRAFT'");
    await db.execute("UPDATE threads SET message_count = 1 WHERE id = 't1'");
    await arrives("risposta", "t1", { date: NOW - HOUR, from: "io@example.com", bodyText: "Buongiorno Anna, ecco." });

    expect(await getPriorityThreads(null, 5, NOW)).toEqual([]);
    expect(await runTriage(NOW)).toMatchObject({ status: "idle" });
    expect(runAiJson).toHaveBeenCalledTimes(1);
  });

  it("shows the model the received message, and knows a reply written from an alias", async () => {
    await (await getDb()).execute("INSERT INTO send_as_aliases (id, account_id, email) VALUES ($1, $2, $3)", ["al1", "acc1", "vendite@example.com"]);
    await addThread("t1", { messageCount: 2 });
    await addMessage("m1", "t1", { date: NOW - 2 * HOUR, bodyText: "Quando consegnate?", fromName: "Anna" });
    await addMessage("m2", "t1", { date: NOW - HOUR, bodyText: "Giovedì mattina.", from: "Vendite@example.com" });
    let shown = "";
    modelSays((_n, block) => {
      shown = block;
      return { summary: "Anna chiede quando consegnate", priority: "normal", reason: "none" };
    });

    await runTriage(NOW);

    expect(shown).toContain("From: Anna <anna@studio.it>");
    expect(shown).toContain("State: unread, the user already sent a reply");
    expect(shown).toContain("Text: Quando consegnate?");
  });

  it("gives up on a thread the model cannot handle, and still does after a restart", async () => {
    await addMail("muto", { lastMessageAt: NOW - HOUR });
    modelSays(() => null);
    vi.mocked(runAiJson).mockImplementation((async (_task: AiTask, req: AiRunRequest, validate: (v: unknown) => unknown) => {
      if (typeof req.messages === "function") req.messages({ maxInputChars: 120_000 });
      // The model numbers the threads by itself: nothing in its answer can be used.
      if (validate({ threads: [{ id: 1, summary: "Boh", priority: "normal", reason: "none" }] }) !== null) throw new Error("accepted");
      const { AiError } = await import("@/services/ai/errors");
      throw new AiError("BAD_RESPONSE");
    }) as unknown as typeof runAiJson);

    expect(await runTriage(NOW)).toMatchObject({ status: "failed", error: "BAD_RESPONSE" });
    resetTriageState(); // the app is closed and opened again
    expect(await runTriage(NOW)).toMatchObject({ status: "failed" });
    resetTriageState();
    expect(await runTriage(NOW)).toMatchObject({ status: "idle", batches: 0 });
    resetTriageState();
    expect(await runTriage(NOW)).toMatchObject({ status: "idle", batches: 0 });

    expect(runAiJson).toHaveBeenCalledTimes(2);
  });

  it("lists what waits for the user, and Fatto hides a thread until its next message", async () => {
    await addMail("urgente", { lastMessageAt: NOW - HOUR, fromName: "Anna", bodyText: "Mi risponde entro oggi?" });
    await addMail("notifica", { lastMessageAt: NOW - 2 * HOUR, from: "noreply@shop.it", bodyText: "Il tuo ordine è partito." });
    await addThread("risposta-data", { lastMessageAt: NOW - 3 * HOUR, messageCount: 2, isRead: true });
    await addMessage("m3", "risposta-data", { date: NOW - 4 * HOUR, bodyText: "Mi conferma?" });
    await addMessage("m4", "risposta-data", { date: NOW - 3 * HOUR, from: "io@example.com", bodyText: "Confermo." });
    modelSays((_n, block) =>
      block.includes("ordine")
        ? { summary: "Ordine spedito", priority: "low", reason: "none" }
        : { summary: "Chiede una risposta", priority: "high", reason: "reply_needed" },
    );
    await runTriage(NOW);

    const items = await getPriorityThreads(null, 5, NOW);

    // "notifica" is low; "risposta-data" is read and the user wrote last.
    expect(items.map((i) => i.thread.id)).toEqual(["urgente"]);
    expect(items[0]).toMatchObject({
      fingerprint: `t1:${NOW - HOUR}`,
      triage: { summary: "Chiede una risposta", priority: "high", reason: "reply_needed" },
      thread: { accountId: "acc1", fromName: "Anna", fromAddress: "anna@studio.it", isRead: false, labelIds: ["INBOX"], messageCount: 1 },
    });

    await dismissPriorityThread("acc1", "urgente", items[0]!.fingerprint);
    expect(await getPriorityThreads(null, 5, NOW)).toEqual([]);

    // A draft of the user's does not bring it back, and costs nothing.
    await arrives("bozza", "urgente", { date: NOW - 30 * 60_000, from: "io@example.com", draft: true });
    expect(await runTriage(NOW)).toMatchObject({ status: "idle" });
    expect(await getPriorityThreads(null, 5, NOW)).toEqual([]);

    // Anna writes again: the thread is triaged again and comes back.
    await arrives("m5", "urgente", { date: NOW, fromName: "Anna", bodyText: "Allora?" });
    expect(await getPriorityThreads(null, 5, NOW)).toEqual([]);
    await runTriage(NOW);

    expect((await getPriorityThreads(null, 5, NOW)).map((i) => i.thread.id)).toEqual(["urgente"]);
  });

  it("keeps a read thread in the section while it is not answered, within 7 days and up to the limit", async () => {
    for (let i = 0; i < 7; i++) {
      await addMail(`t${i}`, { lastMessageAt: NOW - (i + 1) * HOUR, isRead: i % 2 === 0 });
    }
    await addMail("otto-giorni", { lastMessageAt: NOW - 8 * DAY });
    modelSays(() => ({ summary: "Chiede una risposta", priority: "high", reason: "reply_needed" }));
    await runTriage(NOW);

    const items = await getPriorityThreads(null, 5, NOW);

    expect(items.map((i) => i.thread.id)).toEqual(["t0", "t1", "t2", "t3", "t4"]);
    expect((await getPriorityThreads("acc1", 2, NOW)).map((i) => i.thread.id)).toEqual(["t0", "t1"]);
    expect(await getPriorityThreads("un-altro-account", 5, NOW)).toEqual([]);
    // The list's read filter, and threads the user just archived.
    expect((await getPriorityThreads(null, 5, NOW, { readFilter: "unread" })).map((i) => i.thread.id)).toEqual(["t1", "t3", "t5"]);
    expect(
      (await getPriorityThreads(null, 5, NOW, { exclude: (_account, id) => id === "t0" })).map((i) => i.thread.id),
    ).toEqual(["t1", "t2", "t3", "t4", "t5"]);
  });
});
