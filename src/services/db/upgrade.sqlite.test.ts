// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});
// The key file is on the disk of the installed app: here "enc:" stands for encrypted.
vi.mock("@/utils/crypto", () => ({
  encryptValue: vi.fn(async (value: string) => `enc:${value}`),
  decryptValue: vi.fn(async (value: string) => value.replace(/^enc:/, "")),
  isEncrypted: (value: string) => value.startsWith("enc:"),
}));

import { getDb } from "@/services/db/connection";
import { migrateLegacyAiSettings } from "@/services/ai/legacyMigration";
import { readLine } from "@/services/ai/line";
import { getAiAccount, listAiAccountInfos } from "@/services/db/aiAccounts";
import { addTestMail, openRealSqlite } from "@/test/realSqlite";
import { runMigrations } from "./migrations";
import { getSetting, setSetting } from "./settings";

vi.setConfig({ testTimeout: 20_000, hookTimeout: 30_000 });

/**
 * A database as version 0.5.13 leaves it (28 migrations), with the data of
 * someone who used it, opened by this version. What 29 and later add is taken
 * away from a database built here: 0.5.13 itself is not at hand.
 */
let opened: ReturnType<typeof openRealSqlite>;
const rows = (sql: string) => opened.raw.prepare(sql).all() as Record<string, unknown>[];

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  opened = openRealSqlite();
  vi.mocked(getDb).mockResolvedValue(opened.db as unknown as Awaited<ReturnType<typeof getDb>>);
  await runMigrations();
  opened.raw.exec("DROP TABLE ai_results; DROP TABLE ai_accounts; DELETE FROM _migrations WHERE version > 28;");

  await addTestMail(opened.db, { id: "m1", threadId: "t1", subject: "Preventivo", body: "Ecco il preventivo", date: 1_766_000_000_000 });
  await opened.db.execute(
    "INSERT INTO ai_cache (id, account_id, thread_id, type, content) VALUES ($1, $2, $3, $4, $5)",
    ["c1", "acc1", "t1", "summary", "Riassunto vecchio"],
  );
  await setSetting("ai_provider", "openai");
  await setSetting("openai_api_key", "enc:sk-finta");
  await setSetting("claude_api_key", "enc:sk-ant-finta");
  await setSetting("ai_auto_categorize", "false");
});

describe("a database of version 0.5.13 opened by this version", () => {
  it("reaches the last migration with the mail as it was, and an empty old cache", async () => {
    const before = rows("SELECT * FROM messages");
    await runMigrations();

    expect(rows("SELECT MAX(version) AS v FROM _migrations")[0]?.v).toBe(31);
    expect(rows("SELECT * FROM messages")).toEqual(before);
    expect(rows("SELECT rowid FROM messages_fts WHERE messages_fts MATCH '\"preventivo\"'")).toHaveLength(1);
    expect(rows("SELECT * FROM ai_cache")).toEqual([]);
    expect(rows("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("turns the old keys into accounts, with only the chosen provider on the lines", async () => {
    await runMigrations();
    await migrateLegacyAiSettings();

    const accounts = await listAiAccountInfos();
    expect(accounts.map((a) => a.kind).sort()).toEqual(["claude", "openai"]);
    const openai = accounts.find((a) => a.kind === "openai")!;
    expect((await getAiAccount(openai.id))?.secret).toBe("sk-finta");
    expect(rows("SELECT secret FROM ai_accounts").every((r) => String(r.secret).startsWith("enc:"))).toBe(true);
    for (const tier of ["interactive", "background"] as const) {
      const line = await readLine(tier);
      expect(line.length).toBeGreaterThan(0);
      expect(line.every((step) => step.accountId === openai.id)).toBe(true);
    }
    // Who had said no to the automatic categories is not given other automatic jobs.
    expect(await getSetting("ai_auto_categorize")).toBe("false");

    // Opening the app again changes nothing.
    await runMigrations();
    await migrateLegacyAiSettings();
    expect(await listAiAccountInfos()).toEqual(accounts);
  });
});
