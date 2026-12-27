import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});

import { getDb } from "@/services/db/connection";
import { createMockDb } from "@/test/mocks";
import {
  getAiResult,
  getAiResultsForThreads,
  setAiResult,
  deleteAiResult,
  saveAiResult,
  threadFingerprint,
} from "./aiResults";

const mockDb = createMockDb();

function row(overrides: Record<string, unknown> = {}) {
  return {
    account_id: "acc",
    thread_id: "t1",
    fingerprint: "m2:b",
    content: "riassunto",
    model: "claude-haiku-5-5",
    created_at: 123,
    ...overrides,
  };
}

describe("aiResults", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  describe("getAiResult", () => {
    it("returns the stored result when the fingerprint matches", async () => {
      mockDb.select.mockResolvedValueOnce([row()] as never);

      const result = await getAiResult("acc", "t1", "summary", "", "m2:b");

      expect(result).toEqual({ content: "riassunto", model: "claude-haiku-5-5", createdAt: 123 });
      expect(mockDb.select).toHaveBeenCalledWith(expect.stringContaining("FROM ai_results"), [
        "acc",
        "t1",
        "summary",
        "",
      ]);
    });

    it("returns null when the thread changed since the result was stored", async () => {
      mockDb.select.mockResolvedValueOnce([row()] as never);
      expect(await getAiResult("acc", "t1", "summary", "", "m3:c")).toBeNull();
    });

    it("ignores the fingerprint when the caller passes none", async () => {
      mockDb.select.mockResolvedValueOnce([row()] as never);
      expect((await getAiResult("acc", "t1", "summary"))?.content).toBe("riassunto");
    });

    it("returns null when nothing is stored", async () => {
      expect(await getAiResult("acc", "t1", "summary", "it")).toBeNull();
    });
  });

  describe("getAiResultsForThreads", () => {
    it("reads many threads in one query and maps them by thread id", async () => {
      mockDb.select.mockResolvedValueOnce([
        row(),
        row({ thread_id: "t2", content: "altro", fingerprint: "t4:9" }),
      ] as never);

      const map = await getAiResultsForThreads("acc", ["t1", "t2", "t3"], "list_summary");

      expect(mockDb.select).toHaveBeenCalledTimes(1);
      const [sql, params] = mockDb.select.mock.calls[0] as unknown as [string, unknown[]];
      expect(sql).toContain("account_id = $2");
      expect(sql).toContain("thread_id IN ($3, $4, $5)");
      expect(params).toEqual(["list_summary", "acc", "t1", "t2", "t3"]);
      expect(map.get("t2")).toEqual({ content: "altro", fingerprint: "t4:9", accountId: "acc" });
      expect(map.has("t3")).toBe(false);
    });

    it("reads across accounts when the account is null", async () => {
      await getAiResultsForThreads(null, ["t1"], "list_summary");

      const [sql, params] = mockDb.select.mock.calls[0] as unknown as [string, unknown[]];
      expect(sql).not.toContain("account_id = $");
      expect(params).toEqual(["list_summary", "t1"]);
    });

    it("does not query for an empty list and splits very long lists", async () => {
      expect((await getAiResultsForThreads("acc", [], "k")).size).toBe(0);
      expect(mockDb.select).not.toHaveBeenCalled();

      const ids = Array.from({ length: 1200 }, (_, i) => `t${i}`);
      await getAiResultsForThreads("acc", ids, "k");
      expect(mockDb.select).toHaveBeenCalledTimes(3);
    });
  });

  it("upserts a result with key, fingerprint and model", async () => {
    await setAiResult("acc", "t1", "translation", "ciao", { key: "it", fingerprint: "m1:a", model: "gpt-6-luna" });

    const [sql, params] = mockDb.execute.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("ON CONFLICT(account_id, thread_id, kind, key) DO UPDATE");
    expect(params.slice(0, 7)).toEqual(["acc", "t1", "translation", "it", "m1:a", "ciao", "gpt-6-luna"]);
    expect(typeof params[7]).toBe("number");
  });

  it("deletes one key, or every key of the kind when none is given", async () => {
    await deleteAiResult("acc", "t1", "auto_draft", "reply");
    expect(mockDb.execute).toHaveBeenLastCalledWith(expect.stringContaining("AND key = $4"), [
      "acc",
      "t1",
      "auto_draft",
      "reply",
    ]);

    await deleteAiResult("acc", "t1", "auto_draft");
    expect(mockDb.execute).toHaveBeenLastCalledWith(
      "DELETE FROM ai_results WHERE account_id = $1 AND thread_id = $2 AND kind = $3",
      ["acc", "t1", "auto_draft"],
    );
  });

  describe("saveAiResult", () => {
    it("stores the result like setAiResult", async () => {
      await saveAiResult("acc", "t1", "summary", "riassunto", { fingerprint: "m1:a" });

      const [sql, params] = mockDb.execute.mock.calls[0] as unknown as [string, unknown[]];
      expect(sql).toContain("INSERT INTO ai_results");
      expect(params.slice(0, 6)).toEqual(["acc", "t1", "summary", "", "m1:a", "riassunto"]);
    });

    // The thread was deleted while the model was answering: the row has nothing to belong to.
    it("does not fail when the row cannot be written, and logs nothing of its content", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      mockDb.execute.mockRejectedValueOnce(new Error("FOREIGN KEY constraint failed: riassunto segreto") as never);

      await expect(saveAiResult("acc", "gone", "summary", "riassunto segreto")).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("segreto");
      warn.mockRestore();
    });
  });

  describe("threadFingerprint", () => {
    it("changes when a message is added", () => {
      const before = threadFingerprint([{ id: "a" }, { id: "b" }]);
      const after = threadFingerprint([{ id: "a" }, { id: "b" }, { id: "c" }]);
      expect(before).toBe("m2:b");
      expect(after).not.toBe(before);
    });

    it("is stable for the same messages and for an empty thread", () => {
      expect(threadFingerprint([{ id: "a" }])).toBe(threadFingerprint([{ id: "a" }]));
      expect(threadFingerprint([])).toBe("m0:");
    });

    // A failed download leaves only the preview: what is computed from it must not stick.
    it("says how many messages had no text yet, so it changes when the text arrives", () => {
      const missing = { body_text: null, body_html: null, body_cached: 0 };
      const loaded = { body_text: "Testo", body_html: null, body_cached: 1 };

      const none = threadFingerprint([{ id: "a", ...missing }, { id: "b", ...missing }]);
      const one = threadFingerprint([{ id: "a", ...loaded }, { id: "b", ...missing }]);
      const all = threadFingerprint([{ id: "a", ...loaded }, { id: "b", ...loaded }]);

      expect(none).toBe("m2:b:nb2");
      expect(one).toBe("m2:b:nb1");
      expect(all).toBe("m2:b");
    });

    it("counts a message as having its text when it was downloaded, even if empty", () => {
      expect(threadFingerprint([{ id: "a", body_text: null, body_html: null, body_cached: 1 }])).toBe("m1:a");
      expect(threadFingerprint([{ id: "a", body_text: null, body_html: "<p>x</p>", body_cached: 0 }])).toBe("m1:a");
      // Callers that only know the ids are not judged on bodies.
      expect(threadFingerprint([{ id: "a" }])).toBe("m1:a");
    });

    it("uses counters for thread rows and changes with either of them", () => {
      const base = threadFingerprint({ messageCount: 3, lastMessageAt: 1000 });
      expect(base).toBe("t3:1000");
      expect(threadFingerprint({ messageCount: 4, lastMessageAt: 1000 })).not.toBe(base);
      expect(threadFingerprint({ messageCount: 3, lastMessageAt: 2000 })).not.toBe(base);
      expect(threadFingerprint({ messageCount: 1, lastMessageAt: null })).toBe("t1:0");
    });
  });
});
