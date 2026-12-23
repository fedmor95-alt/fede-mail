import { describe, it, expect, beforeEach, vi } from "vitest";

const { settings } = vi.hoisted(() => ({ settings: new Map<string, string>() }));

vi.mock("./router", () => ({ isAiAvailable: vi.fn() }));
vi.mock("./aiService", () => ({ categorizeThreads: vi.fn() }));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
}));
vi.mock("@/services/db/threadCategories", () => ({
  getRecentRuleCategorizedThreadIds: vi.fn(),
  setThreadCategoriesBatch: vi.fn(),
}));

import { categorizeNewThreads } from "./categorizationManager";
import { isAiAvailable } from "./router";
import { categorizeThreads } from "./aiService";
import { AiError } from "./errors";
import { getRecentRuleCategorizedThreadIds, setThreadCategoriesBatch } from "@/services/db/threadCategories";

const recent = [{ id: "t1", subject: "Fattura", snippet: null, fromAddress: "a@b.it" }];

beforeEach(() => {
  vi.clearAllMocks();
  settings.clear();
  vi.mocked(isAiAvailable).mockResolvedValue(true);
  vi.mocked(getRecentRuleCategorizedThreadIds).mockResolvedValue(recent as never);
  vi.mocked(categorizeThreads).mockResolvedValue(new Map([["t1", "Updates"]]));
});

describe("categorizeNewThreads", () => {
  it("refines recent threads and stores the result", async () => {
    await categorizeNewThreads("acc1");

    expect(categorizeThreads).toHaveBeenCalledWith([{ id: "t1", subject: "Fattura", snippet: "", fromAddress: "a@b.it" }]);
    expect(setThreadCategoriesBatch).toHaveBeenCalledWith("acc1", new Map([["t1", "Updates"]]));
  });

  it("does nothing when the switch is off", async () => {
    settings.set("ai_auto_categorize", "false");

    await categorizeNewThreads("acc1");

    expect(getRecentRuleCategorizedThreadIds).not.toHaveBeenCalled();
    expect(categorizeThreads).not.toHaveBeenCalled();
  });

  it("does nothing when no account is enabled for automatic jobs", async () => {
    vi.mocked(isAiAvailable).mockResolvedValue(false);

    await categorizeNewThreads("acc1");

    expect(isAiAvailable).toHaveBeenCalledWith("background");
    expect(categorizeThreads).not.toHaveBeenCalled();
  });

  it("never throws: a failed run is logged without the error's details", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(categorizeThreads).mockRejectedValue(new AiError("AUTH_ERROR", undefined, "bad key sk-secret"));

    await expect(categorizeNewThreads("acc1")).resolves.toBeUndefined();

    expect(JSON.stringify(error.mock.calls)).not.toContain("sk-secret");
    expect(setThreadCategoriesBatch).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("stays silent when the day's limit is reached", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(categorizeThreads).mockRejectedValue(new AiError("QUOTA_EXCEEDED"));

    await categorizeNewThreads("acc1");

    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
