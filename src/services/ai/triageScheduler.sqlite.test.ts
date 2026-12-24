import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * The scheduler with nothing of its own replaced: a real `velo-sync-done`
 * event on the window, the real triage, the real rule categorization and
 * the app's schema on a real SQLite (the one built into Node). Only the
 * model and the switches are stand-ins.
 */
const { switches } = vi.hoisted(() => ({
  switches: { list_summaries: true, priority_inbox: true, auto_categorize: false } as Record<string, boolean>,
}));

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});
vi.mock("./router", () => ({ runAiJson: vi.fn(), getBackgroundBudget: vi.fn() }));
vi.mock("./features", () => ({
  isAiFeatureUsable: vi.fn(async (id: string) => switches[id] === true),
  onAiFeaturesChanged: () => () => {},
}));
vi.mock("./aiService", () => ({ categorizeThreadBatch: vi.fn() }));

import { getDb } from "@/services/db/connection";
import { runMigrations } from "@/services/db/migrations";
import { getAiResult, setAiResult } from "@/services/db/aiResults";
import {
  getAiCategory,
  getRecentRuleCategorizedThreadIds,
  getUncategorizedInboxThreadIds,
  setThreadCategory,
} from "@/services/db/threadCategories";
import { useAccountStore } from "@/stores/accountStore";
// The scheduler loads these two when it first needs them; loaded here, a run does not wait for the disk.
import "@/services/categorization/backfillService";
import "./categorizationManager";
import { categorizeThreadBatch } from "./aiService";
import { getBackgroundBudget, runAiJson, type AiRunRequest, type AiTask } from "./router";
import { resetTriageState } from "./triage";
import {
  TRIAGE_DEBOUNCE_MS,
  TRIAGE_MIN_GAP_MS,
  TRIAGE_STARTUP_DELAY_MS,
  startTriageScheduler,
  stopTriageScheduler,
} from "./triageScheduler";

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

const HOUR = 3_600_000;
const START = new Date(2026, 11, 23, 9, 0).getTime();

/** A thread in the inbox with the one message it received, as the IMAP sync stores it. */
async function mailArrives(
  id: string,
  from: string,
  seed: { accountId?: string; listUnsubscribe?: string; date?: number } = {},
) {
  const db = await getDb();
  const accountId = seed.accountId ?? "imap1";
  const date = seed.date ?? Date.now() - HOUR;
  await db.execute(
    "INSERT INTO threads (id, account_id, subject, snippet, last_message_at, message_count) VALUES ($1, $2, $3, $4, $5, 1)",
    [id, accountId, `Oggetto ${id}`, `Anteprima ${id}`, date],
  );
  await db.execute("INSERT INTO thread_labels (thread_id, account_id, label_id) VALUES ($1, $2, 'INBOX')", [id, accountId]);
  await db.execute(
    `INSERT INTO messages (id, account_id, thread_id, from_address, date, snippet, list_unsubscribe, imap_folder)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'INBOX')`,
    [`${id}-m1`, accountId, id, from, date, `Anteprima ${id}`, seed.listUnsubscribe ?? null],
  );
}

async function categoryOf(threadId: string, accountId = "imap1"): Promise<string | null> {
  const rows = await (await getDb()).select<{ category: string }[]>(
    "SELECT category FROM thread_categories WHERE account_id = $1 AND thread_id = $2",
    [accountId, threadId],
  );
  return rows[0]?.category ?? null;
}

/** What happened, in order: the subjects each model call was shown. */
let calls: string[] = [];

function account(id: string, provider: string) {
  return { id, email: `${id}@example.com`, displayName: null, avatarUrl: null, isActive: true, provider };
}

/**
 * Lets a run that has started get to its end. The scheduler loads the
 * categorization code when it first needs it, which the faked clock does not
 * wait for: `setImmediate` is left real for this.
 */
async function runEnds() {
  for (let turn = 0; turn < 40; turn++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
  }
}

/** The scheduler is started and its first, empty run is behind it. */
async function startedAndQuiet() {
  startTriageScheduler();
  await vi.advanceTimersByTimeAsync(TRIAGE_STARTUP_DELAY_MS);
  await runEnds();
  await vi.advanceTimersByTimeAsync(TRIAGE_MIN_GAP_MS);
  calls = [];
  vi.mocked(runAiJson).mockClear();
}

/** What every sync ends with, and the run that follows it. */
async function syncEnds() {
  window.dispatchEvent(new Event("velo-sync-done"));
  await vi.advanceTimersByTimeAsync(TRIAGE_DEBOUNCE_MS);
  await runEnds();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(START);
  vi.clearAllMocks();
  resetTriageState();
  vi.spyOn(console, "log").mockImplementation(() => {});
  calls = [];
  switches.list_summaries = true;
  switches.priority_inbox = true;
  switches.auto_categorize = false;

  vi.mocked(getDb).mockResolvedValue(openDatabase() as unknown as Awaited<ReturnType<typeof getDb>>);
  await runMigrations();
  const db = await getDb();
  await db.execute("INSERT INTO accounts (id, email) VALUES ($1, $2)", ["imap1", "imap1@example.com"]);
  await db.execute("INSERT INTO accounts (id, email) VALUES ($1, $2)", ["gmail1", "gmail1@example.com"]);
  useAccountStore.setState({ accounts: [account("imap1", "imap"), account("gmail1", "gmail_api")] });

  vi.mocked(getBackgroundBudget).mockResolvedValue({ used: 0, cap: 400, remaining: 400 });
  vi.mocked(runAiJson).mockImplementation((async (_task: AiTask, req: AiRunRequest, validate: (v: unknown) => unknown) => {
    const messages = typeof req.messages === "function" ? req.messages({ maxInputChars: 120_000 }) : req.messages;
    const content = messages[0]?.content ?? "";
    const subjects = [...content.matchAll(/^Subject: Oggetto (.*)$/gm)].map((m) => m[1] ?? "");
    calls.push(`triage:${subjects.join(",")}`);
    const ids = [...content.matchAll(/^ID: (\d+)$/gm)].map((m) => Number(m[1]));
    const value = validate({ threads: ids.map((id) => ({ id, summary: `Riassunto ${id}`, priority: "normal", reason: "none" })) });
    return { value, servedBy: { accountId: "ai1", label: "Locale", kind: "ollama", model: "qwen3" }, attempts: [] };
  }) as unknown as typeof runAiJson);
  vi.mocked(categorizeThreadBatch).mockImplementation(async (threads) => {
    calls.push(`categories:${threads.map((t) => t.id).join(",")}`);
    return { categories: new Map(threads.map((t) => [t.id, "Updates"])), sentIds: threads.map((t) => t.id) };
  });
});

afterEach(() => {
  stopTriageScheduler();
  vi.useRealTimers();
});

describe("the scheduler from a sync to the saved results, on a real database", () => {
  it("gives new IMAP mail its category first, so promotions and social mail never reach the model", async () => {
    await startedAndQuiet();
    await mailArrives("persona", "anna@studio.it");
    await mailArrives("promo", "offers@negozio.it");
    await mailArrives("social", "notifiche@facebookmail.com");
    await mailArrives("lista", "mario@negozio.it", { listUnsubscribe: "<mailto:via@negozio.it>" });

    await syncEnds();

    expect(await categoryOf("promo")).toBe("Promotions");
    expect(await categoryOf("social")).toBe("Social");
    expect(await categoryOf("persona")).toBe("Primary");
    expect(await categoryOf("lista")).not.toBeNull();
    // One call, and the promotion and the social notification are not in it.
    expect(runAiJson).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("persona");
    expect(calls[0]).not.toContain("promo");
    expect(calls[0]).not.toContain("social");
    expect(await getAiResult("imap1", "persona", "triage")).not.toBeNull();
    expect(await getAiResult("imap1", "promo", "triage")).toBeNull();
    expect(await getAiResult("imap1", "social", "triage")).toBeNull();
    // AI categories are off: no model was asked for them.
    expect(categorizeThreadBatch).not.toHaveBeenCalled();
  });

  it("asks the model for the categories of IMAP mail only after the triage, when that is switched on", async () => {
    switches.auto_categorize = true;
    await startedAndQuiet();
    await mailArrives("persona", "anna@studio.it");
    await mailArrives("promo", "offers@negozio.it");
    // Gmail mail gets its categories inside its own sync, not here.
    await mailArrives("di-gmail", "luca@studio.it", { accountId: "gmail1" });

    await syncEnds();

    expect(calls.map((c) => c.split(":")[0])).toEqual(["triage", "categories"]);
    expect(calls[0]).not.toContain("promo");
    expect(calls[1]).toBe("categories:persona,promo");
    expect(await categoryOf("di-gmail", "gmail1")).toBeNull();
  });

  it("costs nothing more when the next sync brings nothing new", async () => {
    await startedAndQuiet();
    await mailArrives("persona", "anna@studio.it");
    await syncEnds();
    expect(runAiJson).toHaveBeenCalledTimes(1);

    for (let sync = 0; sync < 3; sync++) {
      await vi.advanceTimersByTimeAsync(TRIAGE_MIN_GAP_MS);
      await syncEnds();
    }

    expect(runAiJson).toHaveBeenCalledTimes(1);
  });

  it("does nothing at all when every switch is off", async () => {
    switches.list_summaries = false;
    switches.priority_inbox = false;
    await startedAndQuiet();
    await mailArrives("promo", "offers@negozio.it");

    await syncEnds();

    expect(runAiJson).not.toHaveBeenCalled();
    expect(await categoryOf("promo")).toBeNull();
  });
});

describe("categories on a real database", () => {
  it("lists uncategorized inbox threads with the sender and the unsubscribe header of their latest message", async () => {
    await mailArrives("lista", "mario@negozio.it", { listUnsubscribe: "<mailto:via@negozio.it>" });
    await mailArrives("persona", "anna@studio.it", { date: Date.now() - 2 * HOUR });
    await mailArrives("fatta", "anna@studio.it");
    await setThreadCategory("imap1", "fatta", "Primary", false);

    const threads = await getUncategorizedInboxThreadIds("imap1", 20);

    expect(threads.map((t) => [t.id, t.fromAddress, t.listUnsubscribe])).toEqual([
      ["lista", "mario@negozio.it", "<mailto:via@negozio.it>"],
      ["persona", "anna@studio.it", null],
    ]);
  });

  it("knows the category the model gave a thread, and nothing else as one", async () => {
    await mailArrives("data", "anna@studio.it");
    await mailArrives("nessuna", "anna@studio.it");
    await mailArrives("strana", "anna@studio.it");
    await mailArrives("mai-chiesta", "anna@studio.it");
    await setAiResult("imap1", "data", "auto_category", "Newsletters", { fingerprint: "t1:1" });
    // Asked, and the model had no category for it.
    await setAiResult("imap1", "nessuna", "auto_category", "", { fingerprint: "t1:1" });
    await setAiResult("imap1", "strana", "auto_category", "Urgente", { fingerprint: "t1:1" });
    await setAiResult("imap1", "mai-chiesta", "triage", "Primary", { fingerprint: "t1:1" });

    expect(await getAiCategory("imap1", "data")).toBe("Newsletters");
    expect(await getAiCategory("imap1", "nessuna")).toBeNull();
    expect(await getAiCategory("imap1", "strana")).toBeNull();
    expect(await getAiCategory("imap1", "mai-chiesta")).toBeNull();
    expect(await getAiCategory("gmail1", "data")).toBeNull();
  });

  it("says what a thread received, which a draft of the user's does not change", async () => {
    await mailArrives("t1", "anna@studio.it", { date: 5000 });
    await setThreadCategory("imap1", "t1", "Primary", false);
    const [before] = await getRecentRuleCategorizedThreadIds("imap1", 20);

    const db = await getDb();
    await db.execute(
      "INSERT INTO messages (id, account_id, thread_id, from_address, date) VALUES ('bozza', 'imap1', 't1', 'imap1@example.com', 9000)",
    );
    await db.execute("UPDATE threads SET message_count = 2, last_message_at = 9000 WHERE id = 't1'");
    const [after] = await getRecentRuleCategorizedThreadIds("imap1", 20);

    expect(before).toMatchObject({ id: "t1", messageCount: 1, lastMessageAt: 5000, receivedFingerprint: "t1:5000" });
    expect(after).toMatchObject({ id: "t1", messageCount: 2, lastMessageAt: 9000, receivedFingerprint: "t1:5000" });
  });
});
