import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});

import { getDb } from "@/services/db/connection";
import { createMockDb } from "@/test/mocks";
import { bumpDayCounter, deleteSetting, readDayCounter } from "./settings";

const mockDb = createMockDb();

describe("settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  it("removes a setting altogether", async () => {
    await deleteSetting("copilot_api_key");

    expect(mockDb.execute).toHaveBeenCalledWith("DELETE FROM settings WHERE key = $1", ["copilot_api_key"]);
  });

  // What the statement does to the stored value is checked on a real SQLite
  // database in aiData.sqlite.test.ts.
  it("counts in one statement, so two windows cannot overwrite each other's count", async () => {
    await bumpDayCounter("ai_background_usage", "2026-12-23");

    expect(mockDb.select).not.toHaveBeenCalled();
    expect(mockDb.execute).toHaveBeenCalledTimes(1);
    const [sql, params] = mockDb.execute.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("ON CONFLICT(key) DO UPDATE");
    expect(params).toEqual(["ai_background_usage", "2026-12-23"]);
  });

  it("reads a day counter, and nothing from another day or from an unreadable value", () => {
    expect(readDayCounter("2026-12-23:7", "2026-12-23")).toBe(7);
    expect(readDayCounter("2026-12-22:7", "2026-12-23")).toBe(0);
    expect(readDayCounter(null, "2026-12-23")).toBe(0);
    expect(readDayCounter("", "2026-12-23")).toBe(0);
    expect(readDayCounter("2026-12-23:", "2026-12-23")).toBe(0);
    expect(readDayCounter("2026-12-23:abc", "2026-12-23")).toBe(0);
    expect(readDayCounter("2026-12-23:-4", "2026-12-23")).toBe(0);
    // The format the counter had before: not a count of today in the new one.
    expect(readDayCounter('{"day":"2026-12-23","count":9}', "2026-12-23")).toBe(0);
  });
});
