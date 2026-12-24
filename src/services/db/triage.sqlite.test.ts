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
import { setAiResult } from "./aiResults";
import {
  getHighPriorityRows,
  getMessageHeadsForThreads,
  getOwnAddresses,
  getTriageCandidatePage,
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

function openDatabase() {
  const raw = new sqlite.DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  return {
    select: async (sql: string, params: unknown[] = []) => raw.prepare(positional(sql)).all(...params),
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
  seed: { accountId?: string; from?: string; fromName?: string | null; date?: number; bodyText?: string | null; snippet?: string } = {},
) {
  await (await getDb()).execute(
    `INSERT INTO messages (id, account_id, thread_id, from_address, from_name, date, body_text, snippet, body_cached)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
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
    ],
  );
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

describe("triage queries on a real SQLite database", () => {
  describe("getTriageCandidatePage", () => {
    it("lists inbox threads since the given time, newest first, with their saved fingerprint", async () => {
      await addThread("vecchio", { lastMessageAt: NOW - 20 * DAY });
      await addThread("ieri", { lastMessageAt: NOW - DAY });
      await addThread("oggi", { lastMessageAt: NOW - HOUR, messageCount: 3, isRead: true });
      await setAiResult("acc1", "ieri", "triage", "{}", { fingerprint: "t1:123" });
      await setAiResult("acc1", "oggi", "summary", "altro tipo", { fingerprint: "m3:x" });

      const rows = await getTriageCandidatePage(NOW - 14 * DAY, 200, 0);

      expect(rows.map((r) => [r.id, r.triage_fingerprint])).toEqual([
        ["oggi", null],
        ["ieri", "t1:123"],
      ]);
      expect(rows[0]).toMatchObject({ account_id: "acc1", subject: "Oggetto oggi", message_count: 3, last_message_at: NOW - HOUR, is_read: 1 });
    });

    it("leaves out archived and snoozed threads and the Promotions and Social categories", async () => {
      await addThread("archiviato", { labels: ["SENT"] });
      await addThread("posticipato", { snoozed: true });
      await addThread("promo", { category: "Promotions" });
      await addThread("social", { category: "Social" });
      await addThread("aggiornamento", { category: "Updates", lastMessageAt: NOW - 2 * HOUR });
      await addThread("newsletter", { category: "Newsletters", lastMessageAt: NOW - 3 * HOUR });
      await addThread("principale", { category: "Primary", lastMessageAt: NOW - 4 * HOUR });
      await addThread("senza-categoria", { lastMessageAt: NOW - 5 * HOUR });

      const rows = await getTriageCandidatePage(NOW - 14 * DAY, 200, 0);

      expect(rows.map((r) => r.id)).toEqual(["aggiornamento", "newsletter", "principale", "senza-categoria"]);
    });

    it("pages through the list", async () => {
      for (let i = 0; i < 5; i++) await addThread(`t${i}`, { lastMessageAt: NOW - i * HOUR });

      expect((await getTriageCandidatePage(0, 2, 0)).map((r) => r.id)).toEqual(["t0", "t1"]);
      expect((await getTriageCandidatePage(0, 2, 2)).map((r) => r.id)).toEqual(["t2", "t3"]);
      expect((await getTriageCandidatePage(0, 2, 4)).map((r) => r.id)).toEqual(["t4"]);
    });

    it("covers every mail account", async () => {
      await addAccount("acc2", "altro@example.com");
      await addThread("stesso", { accountId: "acc1" });
      await addThread("stesso", { accountId: "acc2", lastMessageAt: NOW - 2 * HOUR });
      await setAiResult("acc2", "stesso", "triage", "{}", { fingerprint: "t1:9" });

      const rows = await getTriageCandidatePage(0, 200, 0);

      expect(rows.map((r) => [r.account_id, r.triage_fingerprint])).toEqual([
        ["acc1", null],
        ["acc2", "t1:9"],
      ]);
    });
  });

  it("getMessageHeadsForThreads gives who wrote each message, oldest first, for one account", async () => {
    await addAccount("acc2", "altro@example.com");
    await addThread("t1", { messageCount: 2 });
    await addThread("t2");
    await addThread("t1", { accountId: "acc2" });
    await addMessage("m2", "t1", { date: NOW - HOUR, from: "io@example.com", fromName: "Io" });
    await addMessage("m1", "t1", { date: NOW - 2 * HOUR, fromName: "Anna" });
    await addMessage("m3", "t2", { date: NOW - 3 * HOUR });
    await addMessage("mx", "t1", { accountId: "acc2" });

    const heads = await getMessageHeadsForThreads("acc1", ["t1", "t2"]);

    expect(heads.map((h) => h.id)).toEqual(["m3", "m1", "m2"]);
    expect(heads[1]).toEqual({ id: "m1", account_id: "acc1", thread_id: "t1", from_address: "anna@studio.it", from_name: "Anna", date: NOW - 2 * HOUR });
    expect(await getMessageHeadsForThreads("acc1", [])).toEqual([]);
  });

  it("getOwnAddresses gives each account its address and its aliases, in lower case", async () => {
    await addAccount("acc2", "altro@example.com");
    await (await getDb()).execute("INSERT INTO send_as_aliases (id, account_id, email) VALUES ($1, $2, $3)", ["al1", "acc1", "Vendite@Example.com"]);

    const own = await getOwnAddresses();

    expect([...(own.get("acc1") ?? [])].sort()).toEqual(["io@example.com", "vendite@example.com"]);
    expect([...(own.get("acc2") ?? [])]).toEqual(["altro@example.com"]);
  });

  it("getTriageRowsForThreads joins each result with its thread's counters", async () => {
    await addAccount("acc2", "altro@example.com");
    await addThread("t1", { messageCount: 2, lastMessageAt: 5000 });
    await addThread("t2");
    await addThread("t1", { accountId: "acc2", lastMessageAt: 7000 });
    await setAiResult("acc1", "t1", "triage", "uno", { fingerprint: "t2:5000" });
    await setAiResult("acc1", "t1", "summary", "altro tipo");
    await setAiResult("acc2", "t1", "triage", "due", { fingerprint: "t1:7000" });

    expect(await getTriageRowsForThreads("acc1", ["t1", "t2", "manca"])).toEqual([
      { account_id: "acc1", thread_id: "t1", fingerprint: "t2:5000", content: "uno", message_count: 2, last_message_at: 5000 },
    ]);
    const everywhere = await getTriageRowsForThreads(null, ["t1"]);
    expect(everywhere.map((r) => r.account_id).sort()).toEqual(["acc1", "acc2"]);
    expect(await getTriageRowsForThreads(null, [])).toEqual([]);
  });

  describe("getHighPriorityRows", () => {
    const high = '{"summary":"Chiede una risposta","priority":"high","reason":"reply_needed"}';
    const normal = '{"summary":"Per conoscenza","priority":"normal","reason":"none"}';

    it("gives high-priority inbox threads since the given time with their latest sender", async () => {
      await addThread("alta", { messageCount: 2 });
      await addMessage("m1", "alta", { date: NOW - 3 * HOUR, fromName: "Prima" });
      await addMessage("m2", "alta", { date: NOW - HOUR, fromName: "Anna Bianchi", from: "anna@studio.it" });
      await setAiResult("acc1", "alta", "triage", high, { fingerprint: "t2:1" });
      await addThread("normale", { lastMessageAt: NOW - 2 * HOUR });
      await setAiResult("acc1", "normale", "triage", normal);
      await addThread("vecchia", { lastMessageAt: NOW - 8 * DAY });
      await setAiResult("acc1", "vecchia", "triage", high);
      await addThread("archiviata", { labels: [] });
      await setAiResult("acc1", "archiviata", "triage", high);
      await addThread("posticipata", { snoozed: true });
      await setAiResult("acc1", "posticipata", "triage", high);
      await addThread("senza-triage");

      const rows = await getHighPriorityRows(null, NOW - 7 * DAY, 100);

      expect(rows.map((r) => r.id)).toEqual(["alta"]);
      expect(rows[0]).toMatchObject({
        account_id: "acc1",
        subject: "Oggetto alta",
        message_count: 2,
        is_read: 0,
        from_name: "Anna Bianchi",
        from_address: "anna@studio.it",
        triage_content: high,
        triage_fingerprint: "t2:1",
        dismissed_fingerprint: null,
      });
    });

    it("carries the fingerprint of a dismissal and can be limited to one account", async () => {
      await addAccount("acc2", "altro@example.com");
      await addThread("t1");
      await addThread("t2", { accountId: "acc2", lastMessageAt: NOW - 2 * HOUR });
      await setAiResult("acc1", "t1", "triage", high);
      await setAiResult("acc2", "t2", "triage", high);
      await setAiResult("acc1", "t1", "priority_dismissed", "1", { fingerprint: "t1:5" });

      const all = await getHighPriorityRows(null, 0, 100);
      expect(all.map((r) => [r.id, r.dismissed_fingerprint])).toEqual([
        ["t1", "t1:5"],
        ["t2", null],
      ]);
      expect((await getHighPriorityRows("acc2", 0, 100)).map((r) => r.id)).toEqual(["t2"]);
      expect(await getHighPriorityRows(null, 0, 1)).toHaveLength(1);
    });
  });
});

describe("triage from the run to the list, on a real database", () => {
  it("triages once, shows the result while the thread is unchanged, and again after a new message", async () => {
    await addThread("t1", { lastMessageAt: NOW - HOUR });
    await addMessage("m1", "t1", { bodyText: "Mi manda il preventivo entro venerdì?", fromName: "Anna" });
    modelSays(() => ({ summary: "Anna chiede il preventivo entro venerdì", priority: "high", reason: "deadline", deadline: "2026-12-25" }));

    expect(await runTriage(NOW)).toMatchObject({ status: "done", processed: 1 });
    expect(await runTriage(NOW)).toMatchObject({ status: "idle" });
    expect(runAiJson).toHaveBeenCalledTimes(1);

    const entries = await getTriageForThreads(null, ["t1"]);
    expect(entries.get(triageKey("acc1", "t1"))).toEqual({
      accountId: "acc1",
      threadId: "t1",
      fingerprint: `t1:${NOW - HOUR}`,
      summary: "Anna chiede il preventivo entro venerdì",
      priority: "high",
      reason: "deadline",
      deadline: "2026-12-25",
    });

    // A new message arrives: the saved line no longer describes the thread.
    await (await getDb()).execute("UPDATE threads SET message_count = 2, last_message_at = $1 WHERE id = 't1'", [NOW]);
    await addMessage("m2", "t1", { date: NOW, bodyText: "Anzi, mi serve per giovedì." });

    expect((await getTriageForThreads(null, ["t1"])).size).toBe(0);
    expect(await runTriage(NOW)).toMatchObject({ status: "done", processed: 1 });
    expect(runAiJson).toHaveBeenCalledTimes(2);
    expect((await getTriageForThreads("acc1", ["t1"])).get(triageKey("acc1", "t1"))?.fingerprint).toBe(`t2:${NOW}`);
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
    expect(shown).toContain("State: unread, the user already replied");
    expect(shown).toContain("Text: Quando consegnate?");
  });

  it("lists what waits for the user, and Fatto hides a thread until its next message", async () => {
    await addThread("urgente", { lastMessageAt: NOW - HOUR });
    await addMessage("m1", "urgente", { date: NOW - HOUR, fromName: "Anna", bodyText: "Mi risponde entro oggi?" });
    await addThread("notifica", { lastMessageAt: NOW - 2 * HOUR });
    await addMessage("m2", "notifica", { date: NOW - 2 * HOUR, from: "noreply@shop.it", bodyText: "Il tuo ordine è partito." });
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

    // Anna writes again: the thread is triaged again and comes back.
    await (await getDb()).execute("UPDATE threads SET message_count = 2, last_message_at = $1 WHERE id = 'urgente'", [NOW]);
    await addMessage("m5", "urgente", { date: NOW, fromName: "Anna", bodyText: "Allora?" });
    expect(await getPriorityThreads(null, 5, NOW)).toEqual([]);
    await runTriage(NOW);

    expect((await getPriorityThreads(null, 5, NOW)).map((i) => i.thread.id)).toEqual(["urgente"]);
  });

  it("keeps a read thread in the section while it is not answered, within 7 days and up to the limit", async () => {
    for (let i = 0; i < 7; i++) {
      await addThread(`t${i}`, { lastMessageAt: NOW - (i + 1) * HOUR, isRead: i % 2 === 0 });
      await addMessage(`m${i}`, `t${i}`, { date: NOW - (i + 1) * HOUR });
    }
    await addThread("otto-giorni", { lastMessageAt: NOW - 8 * DAY });
    await addMessage("mv", "otto-giorni", { date: NOW - 8 * DAY });
    modelSays(() => ({ summary: "Chiede una risposta", priority: "high", reason: "reply_needed" }));
    await runTriage(NOW);

    const items = await getPriorityThreads(null, 5, NOW);

    expect(items.map((i) => i.thread.id)).toEqual(["t0", "t1", "t2", "t3", "t4"]);
    expect((await getPriorityThreads("acc1", 2, NOW)).map((i) => i.thread.id)).toEqual(["t0", "t1"]);
    expect(await getPriorityThreads("un-altro-account", 5, NOW)).toEqual([]);
  });
});
