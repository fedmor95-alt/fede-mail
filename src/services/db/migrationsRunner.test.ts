import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});

import { getDb } from "@/services/db/connection";
import { createMockDb } from "@/test/mocks";
import { runMigrations } from "./migrations";

const mockDb = createMockDb();

/** Runs every migration against a recording fake and returns what was sent. */
async function runAll(): Promise<{ statements: string[]; versions: number[] }> {
  vi.spyOn(console, "log").mockImplementation(() => {});
  await runMigrations();
  const calls = mockDb.execute.mock.calls as unknown as [string, unknown[] | undefined][];
  const versions = calls
    .filter(([sql]) => sql.startsWith("INSERT OR IGNORE INTO _migrations"))
    .map(([, params]) => params?.[0] as number);
  return { statements: calls.map(([sql]) => sql), versions };
}

describe("migration runner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  it("numbers migrations uniquely, in ascending order, ending at 31", async () => {
    const { versions } = await runAll();

    expect(new Set(versions).size).toBe(versions.length);
    expect([...versions].sort((a, b) => a - b)).toEqual(versions);
    expect(versions[versions.length - 1]).toBe(31);
  });

  it("creates the AI tables with idempotent statements", async () => {
    const { statements } = await runAll();

    const accounts = statements.find((s) => s.includes("ai_accounts"));
    const results = statements.find((s) => s.startsWith("CREATE TABLE IF NOT EXISTS ai_results"));
    const index = statements.find((s) => s.includes("idx_ai_results_kind"));

    expect(accounts).toMatch(/^CREATE TABLE IF NOT EXISTS ai_accounts/);
    expect(accounts).toContain("secret TEXT");
    expect(results).toContain("PRIMARY KEY (account_id, thread_id, kind, key)");
    expect(results).toContain("fingerprint TEXT NOT NULL DEFAULT ''");
    // The rows go with their thread, and so with the mail account.
    expect(results).toContain("FOREIGN KEY (account_id, thread_id) REFERENCES threads(account_id, id) ON DELETE CASCADE");
    expect(index).toBe(
      "CREATE INDEX IF NOT EXISTS idx_ai_results_kind ON ai_results(account_id, kind, created_at)",
    );
  });

  it("skips migrations that are already applied", async () => {
    mockDb.select.mockImplementation(((sql: string) =>
      Promise.resolve(
        sql.startsWith("SELECT version FROM _migrations")
          ? Array.from({ length: 28 }, (_, i) => ({ version: i + 1 }))
          : sql.includes("sqlite_master")
            ? [{ name: "tasks" }]
            : sql.includes("imap_attachment_repair_v1")
              ? [{ value: "1" }]
              : [],
      )) as never);

    const { versions } = await runAll();

    expect(versions).toEqual([29, 30, 31]);
    mockDb.select.mockImplementation((() => Promise.resolve([])) as never);
  });
});
