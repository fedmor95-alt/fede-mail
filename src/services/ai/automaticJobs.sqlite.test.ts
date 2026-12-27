// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * The automatic jobs with nothing of the app replaced but the model itself:
 * the real router (line, switches, daily limit) on the app's real schema.
 */
const { generate } = vi.hoisted(() => ({ generate: vi.fn() }));

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});
vi.mock("./providerManager", () => ({ getProviderClient: vi.fn(async () => ({ generate })) }));
vi.mock("@/utils/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/crypto")>();
  return { ...actual, encryptValue: vi.fn(async (v: string) => v), decryptValue: vi.fn(async (v: string) => v) };
});
vi.mock("@/services/emailActions", () => ({ addThreadLabel: vi.fn(async () => ({ success: true })) }));

import { getDb } from "@/services/db/connection";
import { runMigrations } from "@/services/db/migrations";
import { createAiAccount } from "@/services/db/aiAccounts";
import { getMessagesForThread } from "@/services/db/messages";
import { insertSmartLabelRule } from "@/services/db/smartLabelRules";
import { getAiCategory, setThreadCategory } from "@/services/db/threadCategories";
import { addThreadLabel } from "@/services/emailActions";
import { backfillSmartLabels } from "@/services/smartLabels/backfillService";
import { addTestMail, openRealSqlite, type TestMail } from "@/test/realSqlite";
import { generateSmartReplies } from "./aiService";
import { categorizeNewThreads } from "./categorizationManager";
import { setAiFeatureEnabled } from "./featureSwitches";
import { writeLine } from "./line";
import { getBackgroundBudget, resetAiRouterState, setBackgroundDailyCap } from "./router";
import { generateThreadSummary, readSavedThreadSummary } from "./threadSummary";
import { getTriageForThreads, resetTriageState, runTriage } from "./triage";
import type { AiRequest } from "./types";

let db: ReturnType<typeof openRealSqlite>["db"];
const NOW = Date.now();

function promptOf(req: AiRequest): string {
  return req.messages.map((m) => m.content).join("\n");
}

/** The numbers of the threads a prompt lists ("ID:1 | From:…"). */
function listed(req: AiRequest): number[] {
  return [...promptOf(req).matchAll(/^ID:(\d+) /gm)].map((m) => Number(m[1]));
}

async function inbox(mail: TestMail): Promise<void> {
  await addTestMail(db, mail);
  await db.execute("INSERT OR IGNORE INTO labels (id, account_id, name, type) VALUES ('INBOX', $1, 'INBOX', 'system')", [
    mail.accountId ?? "acc1",
  ]);
  const threadId = mail.threadId ?? `t-${mail.id}`;
  await db.execute("INSERT OR IGNORE INTO thread_labels (thread_id, account_id, label_id) VALUES ($1, $2, 'INBOX')", [
    threadId,
    mail.accountId ?? "acc1",
  ]);
  await db.execute("UPDATE threads SET last_message_at = $1, snippet = $2 WHERE id = $3", [mail.date, mail.snippet ?? "", threadId]);
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  const opened = openRealSqlite();
  db = opened.db;
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  await runMigrations();
  resetAiRouterState();
  resetTriageState();
  // A small model: few threads fit in one request.
  await createAiAccount({ id: "local", kind: "ollama", label: "Ollama", baseUrl: "http://localhost:11434", meta: { maxInputChars: 6000 } });
  await writeLine("background", [{ accountId: "local", model: "m" }]);
  await writeLine("interactive", [{ accountId: "local", model: "m" }]);
});

describe("smart labels applied to the mail already there", () => {
  beforeEach(async () => {
    for (let i = 0; i < 30; i++) {
      await inbox({ id: `m${i}`, date: NOW - i * 1000, subject: `Oggetto ${i}`, snippet: "x".repeat(280) });
    }
    await db.execute("INSERT INTO labels (id, account_id, name, type) VALUES ('L-lav', 'acc1', 'Lavoro', 'user')");
    await db.execute("INSERT INTO labels (id, account_id, name, type) VALUES ('L-all', 'acc1', 'Allegati', 'user')");
    await insertSmartLabelRule({ accountId: "acc1", labelId: "L-lav", aiDescription: "Lavoro" });
    generate.mockImplementation(async (req: AiRequest) => listed(req).map((n) => `${n}:L1`).join("\n"));
  });

  const labelled = (labelId: string) =>
    vi.mocked(addThreadLabel).mock.calls.filter(([, , id]) => id === labelId).map(([, threadId]) => threadId);

  it("reads every conversation, in as many requests as the model needs", async () => {
    const result = await backfillSmartLabels("acc1");

    expect(result).toEqual({ labeled: 30, checked: 30, stopped: null });
    expect(new Set(labelled("L-lav")).size).toBe(30);
    expect(generate.mock.calls.length).toBeGreaterThan(1);
  });

  it("says how far the model got when the day's limit is reached, and still applies the plain criteria", async () => {
    await insertSmartLabelRule({ accountId: "acc1", labelId: "L-all", aiDescription: "Con allegati", criteria: { hasAttachment: true } });
    await db.execute("INSERT INTO attachments (id, message_id, account_id, filename) VALUES ('a1', 'm29', 'acc1', 'foto.jpg')");
    await setBackgroundDailyCap(0);

    const result = await backfillSmartLabels("acc1", 10);

    expect(result.checked).toBe(30);
    expect(result.stopped).toEqual({
      reason: "I lavori automatici hanno raggiunto il limite di oggi. Riprendono domani.",
      after: 0,
    });
    expect(labelled("L-all")).toEqual(["t-m29"]);
    expect(generate).not.toHaveBeenCalled();
  });

  it("says that the switch is off", async () => {
    await setAiFeatureEnabled("smart_labels", false);
    expect((await backfillSmartLabels("acc1")).stopped?.reason).toBe(
      "La funzione «Etichette smart» è spenta nelle impostazioni.",
    );
  });
});

describe("categories", () => {
  it("are asked once for each mail, within the day's limit", async () => {
    await inbox({ id: "m1", date: NOW, subject: "Sconti" });
    await setThreadCategory("acc1", "t-m1", "Primary", false);
    generate.mockResolvedValue("1:Promotions");

    await setBackgroundDailyCap(0);
    await categorizeNewThreads("acc1");
    expect(generate).not.toHaveBeenCalled();

    await setBackgroundDailyCap(5);
    await Promise.all([categorizeNewThreads("acc1"), categorizeNewThreads("acc1")]);
    await categorizeNewThreads("acc1");

    expect(generate).toHaveBeenCalledTimes(1);
    expect((await getBackgroundBudget()).used).toBe(1);
    expect(await getAiCategory("acc1", "t-m1")).toBe("Promotions");
  });
});

describe("triage", () => {
  it("stops at the day's limit and goes on when it is raised", async () => {
    await inbox({ id: "m1", date: NOW - 60_000, subject: "Conferma", body: "Mi confermi per domani?", fromAddress: "anna@example.com" });
    generate.mockImplementation(async (req: AiRequest) => {
      const id = Number(/\b(1\d\d)\b/.exec(promptOf(req))?.[1]);
      return JSON.stringify({ threads: [{ id, summary: "Chiede conferma per domani", priority: "high", reason: "reply_needed" }] });
    });
    const read = () => getTriageForThreads("acc1", ["t-m1"]);

    await setBackgroundDailyCap(0);
    await runTriage();
    expect(generate).not.toHaveBeenCalled();

    await setBackgroundDailyCap(5);
    await runTriage();
    expect(generate).toHaveBeenCalledTimes(1);
    expect([...(await read()).values()][0]).toMatchObject({ summary: "Chiede conferma per domani", priority: "high" });
  });
});

describe("a draft being written in the conversation", () => {
  const thread = () => getMessagesForThread("acc1", "t1");

  beforeEach(async () => {
    await db.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_auto_summarize', 'true')");
    await inbox({ id: "m1", threadId: "t1", date: NOW - 5000, body: "Ci vediamo giovedì?", fromAddress: "anna@example.com" });
    await db.execute("INSERT INTO labels (id, account_id, name, type) VALUES ('DRAFT', 'acc1', 'DRAFT', 'system')");
  });

  /** What each save of the composer leaves in the database: the draft, under another id. */
  async function draftSaved(id: string) {
    await db.execute("DELETE FROM messages WHERE id LIKE 'draft%'");
    await inbox({ id, threadId: "t1", date: NOW, body: "Sì, cert", fromAddress: "acc1@example.com" });
    await db.execute("INSERT OR IGNORE INTO thread_labels (thread_id, account_id, label_id) VALUES ('t1', 'acc1', 'DRAFT')");
  }

  it("does not make the summary look old, nor is it in the summary", async () => {
    generate.mockResolvedValue("Di cosa si parla\n- Giovedì");
    await generateThreadSummary("t1", "acc1", await thread(), { automatic: true });

    for (const id of ["draft1", "draft2"]) {
      await draftSaved(id);
      expect((await readSavedThreadSummary("acc1", "t1", await thread()))?.current).toBe(true);
      expect((await generateThreadSummary("t1", "acc1", await thread(), { automatic: true })).cached).toBe(true);
    }
    expect(generate).toHaveBeenCalledTimes(1);

    await generateThreadSummary("t1", "acc1", await thread(), { force: true });
    expect(promptOf(generate.mock.calls[1]![0] as AiRequest)).not.toContain("Sì, cert");
  });

  it("does not refresh the quick replies, and neither does the reply once sent", async () => {
    generate.mockResolvedValue('{"replies":["Va bene"]}');
    await generateSmartReplies("t1", "acc1", await thread(), { automatic: true });
    await draftSaved("draft1");
    await generateSmartReplies("t1", "acc1", await thread(), { automatic: true });
    await db.execute("DELETE FROM thread_labels WHERE label_id = 'DRAFT'");
    await generateSmartReplies("t1", "acc1", await thread(), { automatic: true });
    expect(generate).toHaveBeenCalledTimes(1);

    await inbox({ id: "m9", threadId: "t1", date: NOW + 1000, body: "Alle 10?", fromAddress: "anna@example.com" });
    await generateSmartReplies("t1", "acc1", await thread(), { automatic: true });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("counts again once it has been sent, for the summary", async () => {
    generate.mockResolvedValue("Di cosa si parla\n- Giovedì");
    await generateThreadSummary("t1", "acc1", await thread(), { automatic: true });
    await draftSaved("draft1");
    await db.execute("DELETE FROM thread_labels WHERE label_id = 'DRAFT'");
    expect((await readSavedThreadSummary("acc1", "t1", await thread()))?.current).toBe(false);
  });
});
