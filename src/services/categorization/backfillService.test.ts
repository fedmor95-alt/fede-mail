import { describe, it, expect, vi, beforeEach } from "vitest";
import { backfillUncategorizedThreads } from "./backfillService";

vi.mock("@/services/db/threadCategories", () => ({
  getUncategorizedInboxThreadIds: vi.fn(),
  setThreadCategory: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/services/db/threads", () => ({
  getThreadLabelIds: vi.fn(() => Promise.resolve(["INBOX"])),
}));

vi.mock("@/services/db/messages", () => ({
  getMessagesForThread: vi.fn(() => Promise.resolve([])),
}));

import { getUncategorizedInboxThreadIds, setThreadCategory } from "@/services/db/threadCategories";
import { getThreadLabelIds } from "@/services/db/threads";
import { getMessagesForThread } from "@/services/db/messages";

function thread(id: string, fromAddress: string, listUnsubscribe: string | null = null) {
  return { id, subject: `Subject ${id}`, snippet: `Snippet ${id}`, fromAddress, listUnsubscribe };
}

describe("backfillUncategorizedThreads", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // Re-apply safe defaults after reset (resetAllMocks clears everything)
    vi.mocked(setThreadCategory).mockResolvedValue(undefined);
    vi.mocked(getThreadLabelIds).mockResolvedValue(["INBOX"]);
    vi.mocked(getMessagesForThread).mockResolvedValue([]);
    vi.mocked(getUncategorizedInboxThreadIds).mockResolvedValue([]);
  });

  it("categorizes uncategorized threads using rule engine", async () => {
    vi.mocked(getUncategorizedInboxThreadIds).mockResolvedValueOnce([
      thread("t1", "noreply@example.com"),
      thread("t2", "notifications@facebookmail.com"),
    ]);
    // Second call returns empty (no more batches)
    vi.mocked(getUncategorizedInboxThreadIds).mockResolvedValueOnce([]);

    const count = await backfillUncategorizedThreads("acc1");

    expect(count).toBe(2);
    expect(setThreadCategory).toHaveBeenCalledTimes(2);
    // noreply@ → Updates (UPDATE_PREFIXES)
    expect(setThreadCategory).toHaveBeenCalledWith("acc1", "t1", "Updates", false);
    // facebookmail.com → Social (SOCIAL_DOMAINS)
    expect(setThreadCategory).toHaveBeenCalledWith("acc1", "t2", "Social", false);
  });

  it("uses the labels and the unsubscribe header of the latest message", async () => {
    vi.mocked(getUncategorizedInboxThreadIds).mockResolvedValueOnce([
      thread("lista", "mario@negozio.it", "<mailto:leave@negozio.it>"),
      thread("persona", "mario@negozio.it"),
      thread("etichetta", "mario@negozio.it"),
    ]);
    vi.mocked(getThreadLabelIds).mockImplementation(async (_accountId, threadId) =>
      threadId === "etichetta" ? ["INBOX", "CATEGORY_PROMOTIONS"] : ["INBOX"],
    );

    await backfillUncategorizedThreads("acc1");

    const given = new Map(vi.mocked(setThreadCategory).mock.calls.map((call) => [call[1], call[2]]));
    expect(given.get("persona")).toBe("Primary");
    expect(given.get("lista")).not.toBe("Primary");
    expect(given.get("etichetta")).toBe("Promotions");
  });

  // A first run on a large IMAP inbox goes through every thread: loading
  // each one's messages would read every body from the database.
  it("never loads the messages of a thread", async () => {
    vi.mocked(getUncategorizedInboxThreadIds)
      .mockResolvedValueOnce(Array.from({ length: 20 }, (_, i) => thread(`t${i}`, "user@example.com")))
      .mockResolvedValueOnce([]);

    expect(await backfillUncategorizedThreads("acc1")).toBe(20);

    expect(getMessagesForThread).not.toHaveBeenCalled();
  });

  it("skips already-categorized threads (returns 0 for empty batch)", async () => {
    vi.mocked(getUncategorizedInboxThreadIds).mockResolvedValueOnce([]);

    const count = await backfillUncategorizedThreads("acc1");

    expect(count).toBe(0);
    expect(setThreadCategory).not.toHaveBeenCalled();
  });

  it("processes multiple batches when first batch is full", async () => {
    // Create a batch of exactly batchSize items to trigger another batch
    const batchSize = 3;
    const threads = Array.from({ length: batchSize }, (_, i) => thread(`t${i}`, "user@example.com"));

    const mockGetUncategorized = vi.mocked(getUncategorizedInboxThreadIds);
    mockGetUncategorized.mockResolvedValueOnce(threads);
    mockGetUncategorized.mockResolvedValueOnce([]);

    const count = await backfillUncategorizedThreads("acc1", batchSize);

    // Verify the batch loop ran
    expect(mockGetUncategorized).toHaveBeenCalledTimes(2);
    expect(count).toBe(batchSize);
    expect(setThreadCategory).toHaveBeenCalledTimes(batchSize);
    // All from user@example.com -> Primary (default)
    for (let i = 0; i < batchSize; i++) {
      expect(setThreadCategory).toHaveBeenCalledWith("acc1", `t${i}`, "Primary", false);
    }
  });
});
