// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});

import { getDb } from "@/services/db/connection";
import { runMigrations } from "./migrations";
import { getAiResult, saveAiResult, setAiResult } from "./aiResults";
import { bumpDayCounter, getSetting, readDayCounter, setSetting } from "./settings";

/**
 * The statements the app sends, run by a real SQLite (the one built into
 * Node) on a database in memory: what the foreign keys and the counter
 * statement really do cannot be seen on a fake that only records calls.
 */
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): { all(...params: unknown[]): unknown[]; run(...params: unknown[]): { changes: number | bigint } };
  close(): void;
}

const sqlite = process.getBuiltinModule("node:sqlite") as unknown as {
  DatabaseSync: new (path: string) => SqliteDatabase;
};

/** The plugin's `$1` placeholders are SQLite's `?1`. */
function positional(sql: string): string {
  return sql.replace(/\$(\d+)/g, "?$1");
}

function openDatabase() {
  const raw = new sqlite.DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  const db = {
    select: async (sql: string, params: unknown[] = []) => raw.prepare(positional(sql)).all(...params),
    execute: async (sql: string, params: unknown[] = []) => {
      if (params.length === 0) {
        raw.exec(sql);
        return { rowsAffected: 0 };
      }
      return { rowsAffected: Number(raw.prepare(positional(sql)).run(...params).changes) };
    },
  };
  return { raw, db };
}

let raw: SqliteDatabase;

async function addThread(accountId: string, threadId: string) {
  const db = await getDb();
  await db.execute("INSERT OR IGNORE INTO accounts (id, email) VALUES ($1, $2)", [accountId, `${accountId}@example.com`]);
  await db.execute("INSERT INTO threads (id, account_id, subject) VALUES ($1, $2, $3)", [threadId, accountId, "Oggetto"]);
}

function resultCount(): number {
  return (raw.prepare("SELECT COUNT(*) AS n FROM ai_results").all()[0] as { n: number }).n;
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  const opened = openDatabase();
  raw = opened.raw;
  vi.mocked(getDb).mockResolvedValue(opened.db as unknown as Awaited<ReturnType<typeof getDb>>);
  await runMigrations();
});

describe("AI data on a real SQLite database", () => {
  it("applies every migration, and applying them again changes nothing", async () => {
    const versions = () => raw.prepare("SELECT version FROM _migrations ORDER BY version").all() as { version: number }[];
    const applied = versions();
    expect(applied[applied.length - 1]?.version).toBe(31);

    await runMigrations();

    expect(versions()).toEqual(applied);
  });

  describe("ai_results", () => {
    it("keeps a result per thread, kind and key", async () => {
      await addThread("acc1", "t1");

      await setAiResult("acc1", "t1", "summary", "primo", { fingerprint: "m1:a" });
      await setAiResult("acc1", "t1", "summary", "secondo", { fingerprint: "m2:b", model: "claude-haiku-5-5" });
      await setAiResult("acc1", "t1", "translation", "ciao", { key: "it" });

      expect(resultCount()).toBe(2);
      expect(await getAiResult("acc1", "t1", "summary", "", "m2:b")).toMatchObject({
        content: "secondo",
        model: "claude-haiku-5-5",
      });
      expect(await getAiResult("acc1", "t1", "summary", "", "m1:a")).toBeNull();
    });

    it("loses its rows when the thread is deleted", async () => {
      await addThread("acc1", "t1");
      await addThread("acc1", "t2");
      await setAiResult("acc1", "t1", "summary", "uno");
      await setAiResult("acc1", "t1", "smart_replies", "[]");
      await setAiResult("acc1", "t2", "summary", "due");

      await (await getDb()).execute("DELETE FROM threads WHERE account_id = $1 AND id = $2", ["acc1", "t1"]);

      expect(resultCount()).toBe(1);
      expect(await getAiResult("acc1", "t2", "summary")).toMatchObject({ content: "due" });
    });

    it("loses its rows when the mail account is removed", async () => {
      await addThread("acc1", "t1");
      await addThread("acc2", "t1");
      await setAiResult("acc1", "t1", "summary", "uno");
      await setAiResult("acc2", "t1", "summary", "due");

      await (await getDb()).execute("DELETE FROM accounts WHERE id = $1", ["acc1"]);

      expect(resultCount()).toBe(1);
      expect(await getAiResult("acc2", "t1", "summary")).toMatchObject({ content: "due" });
    });

    it("keeps its rows when a thread is synced again", async () => {
      await addThread("acc1", "t1");
      await setAiResult("acc1", "t1", "summary", "uno");

      // What the sync does with a thread it already has.
      await (await getDb()).execute(
        `INSERT INTO threads (id, account_id, subject) VALUES ($1, $2, $3)
         ON CONFLICT(account_id, id) DO UPDATE SET subject = $3`,
        ["t1", "acc1", "Oggetto nuovo"],
      );

      expect(resultCount()).toBe(1);
    });

    it("refuses a row for a thread that does not exist, and saveAiResult lets the caller go on", async () => {
      await addThread("acc1", "t1");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      await expect(setAiResult("acc1", "gone", "summary", "x")).rejects.toThrow();
      await expect(saveAiResult("acc1", "gone", "summary", "x")).resolves.toBeUndefined();

      expect(resultCount()).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });
  });

  describe("a table made by a build that did not tie results to threads", () => {
    const tableSql = () =>
      (raw.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='ai_results'").all()[0] as { sql: string }).sql;

    function makeOldTable() {
      raw.exec(`
        DROP TABLE ai_results;
        CREATE TABLE ai_results (
          account_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          key TEXT NOT NULL DEFAULT '',
          fingerprint TEXT NOT NULL DEFAULT '',
          content TEXT NOT NULL,
          model TEXT,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (account_id, thread_id, kind, key)
        );
        INSERT INTO ai_results (account_id, thread_id, kind, content, created_at)
          VALUES ('gone-account', 'gone-thread', 'summary', 'left behind', 1);
      `);
    }

    it("is made anew at the next start, and then loses its rows with their thread", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      makeOldTable();
      expect(tableSql()).not.toContain("REFERENCES threads");

      await runMigrations();

      expect(tableSql()).toContain("REFERENCES threads(account_id, id) ON DELETE CASCADE");
      expect(resultCount()).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);

      await addThread("acc1", "t1");
      await setAiResult("acc1", "t1", "summary", "uno");
      await (await getDb()).execute("DELETE FROM threads WHERE account_id = $1 AND id = $2", ["acc1", "t1"]);
      expect(resultCount()).toBe(0);
      warn.mockRestore();
    });

    it("leaves a table that is as it should be alone, with what it holds", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await addThread("acc1", "t1");
      await setAiResult("acc1", "t1", "summary", "uno");

      await runMigrations();

      expect(resultCount()).toBe(1);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  describe("the day counter", () => {
    const KEY = "ai_background_usage";
    const count = async (day: string) => readDayCounter(await getSetting(KEY), day);

    it("starts at 1 and adds one each time", async () => {
      await bumpDayCounter(KEY, "2026-12-23");
      expect(await getSetting(KEY)).toBe("2026-12-23:1");

      await bumpDayCounter(KEY, "2026-12-23");
      await bumpDayCounter(KEY, "2026-12-23");
      expect(await getSetting(KEY)).toBe("2026-12-23:3");
    });

    it("never loses a count, however the windows' updates interleave", async () => {
      await Promise.all(Array.from({ length: 25 }, () => bumpDayCounter(KEY, "2026-12-23")));

      expect(await count("2026-12-23")).toBe(25);
    });

    it("starts again on a new day", async () => {
      await bumpDayCounter(KEY, "2026-12-23");
      await bumpDayCounter(KEY, "2026-12-23");

      await bumpDayCounter(KEY, "2026-12-24");

      expect(await getSetting(KEY)).toBe("2026-12-24:1");
      expect(await count("2026-12-23")).toBe(0);
    });

    it("starts again from a value it cannot read", async () => {
      await setSetting(KEY, '{"day":"2026-12-23","count":9}');
      await bumpDayCounter(KEY, "2026-12-23");
      expect(await getSetting(KEY)).toBe("2026-12-23:1");

      await setSetting(KEY, "2026-12-23:abc");
      await bumpDayCounter(KEY, "2026-12-23");
      expect(await getSetting(KEY)).toBe("2026-12-23:1");
    });

    it("goes past 9 and 99 without confusing digits", async () => {
      await setSetting(KEY, "2026-12-23:9");
      await bumpDayCounter(KEY, "2026-12-23");
      expect(await getSetting(KEY)).toBe("2026-12-23:10");

      await setSetting(KEY, "2026-12-23:399");
      await bumpDayCounter(KEY, "2026-12-23");
      expect(await getSetting(KEY)).toBe("2026-12-23:400");
    });
  });
});
