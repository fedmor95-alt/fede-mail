import { describe, it, expect, beforeEach, vi } from "vitest";

const { settings, results } = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  results: new Map<string, { content: string; fingerprint: string; accountId: string }>(),
}));

vi.mock("./router", () => ({ isAiAvailable: vi.fn() }));
vi.mock("./aiService", () => ({ categorizeThreadBatch: vi.fn() }));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
}));
vi.mock("@/services/db/threadCategories", () => ({
  AI_CATEGORY_KIND: "auto_category",
  getRecentRuleCategorizedThreadIds: vi.fn(),
  setThreadCategoriesBatch: vi.fn(),
}));
vi.mock("@/services/db/aiResults", async () => {
  const actual = await vi.importActual<typeof import("@/services/db/aiResults")>("@/services/db/aiResults");
  return {
    threadFingerprint: actual.threadFingerprint,
    getAiResultsForThreads: vi.fn(async (accountId: string, threadIds: string[], kind: string) => {
      const found = new Map<string, { content: string; fingerprint: string; accountId: string }>();
      for (const id of threadIds) {
        const row = results.get(`${accountId}|${id}|${kind}`);
        if (row) found.set(id, row);
      }
      return found;
    }),
    saveAiResult: vi.fn(
      async (accountId: string, threadId: string, kind: string, content: string, opts: { fingerprint?: string } = {}) => {
        results.set(`${accountId}|${threadId}|${kind}`, { content, fingerprint: opts.fingerprint ?? "", accountId });
      },
    ),
  };
});

import { categorizeNewThreads } from "./categorizationManager";
import { isAiAvailable } from "./router";
import { categorizeThreadBatch } from "./aiService";
import { AiError } from "./errors";
import {
  getRecentRuleCategorizedThreadIds,
  setThreadCategoriesBatch,
  type RecentCategorizedThread,
} from "@/services/db/threadCategories";

function recentThread(id: string, overrides: Partial<RecentCategorizedThread> = {}): RecentCategorizedThread {
  return { id, subject: "Fattura", snippet: "", fromAddress: "a@b.it", messageCount: 1, lastMessageAt: 1000, receivedFingerprint: "t1:1000", ...overrides };
}

/** The model is shown every thread it is given and answers "Updates" for each. */
function modelAnswersAll() {
  vi.mocked(categorizeThreadBatch).mockImplementation(async (threads) => ({
    categories: new Map(threads.map((t) => [t.id, "Updates"])),
    sentIds: threads.map((t) => t.id),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  settings.clear();
  results.clear();
  vi.mocked(isAiAvailable).mockResolvedValue(true);
  vi.mocked(getRecentRuleCategorizedThreadIds).mockResolvedValue([
    recentThread("t1", { snippet: null as unknown as string }),
  ]);
  modelAnswersAll();
});

describe("categorizeNewThreads", () => {
  it("refines recent threads and stores the result", async () => {
    await categorizeNewThreads("acc1");

    expect(categorizeThreadBatch).toHaveBeenCalledWith([{ id: "t1", subject: "Fattura", snippet: "", fromAddress: "a@b.it" }]);
    expect(setThreadCategoriesBatch).toHaveBeenCalledWith("acc1", new Map([["t1", "Updates"]]));
  });

  // This runs after every sync that changed anything, reading a message included.
  it("does not send the same threads again at the next sync", async () => {
    vi.mocked(getRecentRuleCategorizedThreadIds).mockResolvedValue([recentThread("t1"), recentThread("t2")]);

    await categorizeNewThreads("acc1");
    await categorizeNewThreads("acc1");
    await categorizeNewThreads("acc1");

    expect(categorizeThreadBatch).toHaveBeenCalledTimes(1);
    expect(setThreadCategoriesBatch).toHaveBeenCalledTimes(1);
  });

  it("sends only what is new: a thread that arrived, or one that got a new message", async () => {
    vi.mocked(getRecentRuleCategorizedThreadIds).mockResolvedValue([recentThread("t1"), recentThread("t2")]);
    await categorizeNewThreads("acc1");

    vi.mocked(getRecentRuleCategorizedThreadIds).mockResolvedValue([
      recentThread("t3"),
      recentThread("t1"),
      recentThread("t2", { messageCount: 2, lastMessageAt: 2000, receivedFingerprint: "t2:2000" }),
    ]);
    await categorizeNewThreads("acc1");

    expect(vi.mocked(categorizeThreadBatch).mock.calls[1]![0].map((t) => t.id)).toEqual(["t3", "t2"]);
  });

  // A draft is stored as one more message of the thread, again at every save.
  it("does not ask again about a thread the user is only writing in", async () => {
    await categorizeNewThreads("acc1");

    for (let save = 1; save <= 3; save++) {
      vi.mocked(getRecentRuleCategorizedThreadIds).mockResolvedValue([
        recentThread("t1", { messageCount: 2, lastMessageAt: 1000 + save * 60_000 }),
      ]);
      await categorizeNewThreads("acc1");
    }

    expect(categorizeThreadBatch).toHaveBeenCalledTimes(1);
    expect(results.get("acc1|t1|auto_category")).toMatchObject({ content: "Updates", fingerprint: "t1:1000" });
  });

  it("does not ask again about a thread the model had no category for", async () => {
    vi.mocked(categorizeThreadBatch).mockResolvedValue({ categories: new Map(), sentIds: ["t1"] });

    await categorizeNewThreads("acc1");
    await categorizeNewThreads("acc1");

    expect(categorizeThreadBatch).toHaveBeenCalledTimes(1);
    expect(setThreadCategoriesBatch).not.toHaveBeenCalled();
  });

  it("asks again about the threads that did not fit in the request", async () => {
    vi.mocked(getRecentRuleCategorizedThreadIds).mockResolvedValue([recentThread("t1"), recentThread("t2")]);
    vi.mocked(categorizeThreadBatch).mockResolvedValueOnce({
      categories: new Map([["t1", "Updates"]]),
      sentIds: ["t1"],
    });

    await categorizeNewThreads("acc1");
    await categorizeNewThreads("acc1");

    expect(vi.mocked(categorizeThreadBatch).mock.calls[1]![0].map((t) => t.id)).toEqual(["t2"]);
  });

  it("tries again after a failed run", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(categorizeThreadBatch).mockRejectedValueOnce(new AiError("NETWORK_ERROR"));

    await categorizeNewThreads("acc1");
    await categorizeNewThreads("acc1");

    expect(categorizeThreadBatch).toHaveBeenCalledTimes(2);
    expect(setThreadCategoriesBatch).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  // Two syncs close together, or a sync and a new account, ask twice.
  it("runs once at a time per mail account, and once more when it was asked for meanwhile", async () => {
    let finish!: () => void;
    vi.mocked(categorizeThreadBatch).mockImplementationOnce(
      (threads) =>
        new Promise((resolve) => {
          finish = () => resolve({ categories: new Map(), sentIds: threads.map((t) => t.id) });
        }),
    );

    const first = categorizeNewThreads("acc1");
    await vi.waitFor(() => expect(categorizeThreadBatch).toHaveBeenCalledTimes(1));
    const second = categorizeNewThreads("acc1");
    const third = categorizeNewThreads("acc1");
    vi.mocked(getRecentRuleCategorizedThreadIds).mockResolvedValue([recentThread("t1"), recentThread("t2")]);
    finish();
    await Promise.all([first, second, third]);

    const sent = vi.mocked(categorizeThreadBatch).mock.calls.map(([threads]) => threads.map((t) => t.id));
    expect(sent).toEqual([["t1"], ["t2"]]);
  });

  it("finds the one mail the model turns down, categorizes the others and never sends it again", async () => {
    const all = Array.from({ length: 8 }, (_, i) => recentThread(`t${i}`));
    vi.mocked(getRecentRuleCategorizedThreadIds).mockResolvedValue(all);
    vi.mocked(categorizeThreadBatch).mockImplementation(async (threads) => {
      if (threads.some((t) => t.id === "t5")) throw new AiError("REFUSED");
      return { categories: new Map(threads.map((t) => [t.id, "Updates"])), sentIds: threads.map((t) => t.id) };
    });

    await categorizeNewThreads("acc1");

    const filed = vi.mocked(setThreadCategoriesBatch).mock.calls.flatMap(([, categories]) => [...categories.keys()]);
    expect(filed.sort()).toEqual(all.map((t) => t.id).filter((id) => id !== "t5"));
    const calls = vi.mocked(categorizeThreadBatch).mock.calls.length;
    expect(calls).toBeLessThanOrEqual(8);

    await categorizeNewThreads("acc1");
    expect(categorizeThreadBatch).toHaveBeenCalledTimes(calls);
  });

  it("gives up after a few requests when every mail is turned down", async () => {
    vi.mocked(getRecentRuleCategorizedThreadIds).mockResolvedValue(
      Array.from({ length: 20 }, (_, i) => recentThread(`t${i}`)),
    );
    vi.mocked(categorizeThreadBatch).mockRejectedValue(new AiError("BAD_RESPONSE"));

    await categorizeNewThreads("acc1");
    await categorizeNewThreads("acc1");

    expect(categorizeThreadBatch).toHaveBeenCalledTimes(8);
  });

  it("keeps each mail account's threads apart", async () => {
    await categorizeNewThreads("acc1");
    await categorizeNewThreads("acc2");

    expect(categorizeThreadBatch).toHaveBeenCalledTimes(2);
  });

  it("does nothing when the switch is off", async () => {
    settings.set("ai_auto_categorize", "false");

    await categorizeNewThreads("acc1");

    expect(getRecentRuleCategorizedThreadIds).not.toHaveBeenCalled();
    expect(categorizeThreadBatch).not.toHaveBeenCalled();
  });

  it("does nothing when no account is enabled for automatic jobs", async () => {
    vi.mocked(isAiAvailable).mockResolvedValue(false);

    await categorizeNewThreads("acc1");

    expect(isAiAvailable).toHaveBeenCalledWith("background");
    expect(categorizeThreadBatch).not.toHaveBeenCalled();
  });

  it("never throws: a failed run is logged without the error's details", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(categorizeThreadBatch).mockRejectedValue(new AiError("AUTH_ERROR", undefined, "bad key sk-secret"));

    await expect(categorizeNewThreads("acc1")).resolves.toBeUndefined();

    expect(JSON.stringify(error.mock.calls)).not.toContain("sk-secret");
    expect(setThreadCategoriesBatch).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("stays silent when the day's limit is reached", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(categorizeThreadBatch).mockRejectedValue(new AiError("DAILY_LIMIT"));

    await categorizeNewThreads("acc1");

    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
