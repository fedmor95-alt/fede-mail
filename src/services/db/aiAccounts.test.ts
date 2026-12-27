import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/db/connection")>();
  return { ...actual, getDb: vi.fn() };
});

vi.mock("@/utils/crypto", () => ({
  encryptValue: vi.fn(async (v: string) => `enc(${v})`),
  decryptValue: vi.fn(async (v: string) => {
    const m = /^enc\((.*)\)$/.exec(v);
    if (!m) throw new Error("bad ciphertext");
    return m[1];
  }),
}));

import { getDb } from "@/services/db/connection";
import { createMockDb } from "@/test/mocks";
import { onAiConfigChanged } from "@/services/ai/configEvents";
import {
  listAiAccounts,
  listAiAccountInfos,
  getAiAccount,
  getAiAccountInfo,
  legacyAiAccountId,
  createAiAccount,
  updateAiAccount,
  deleteAiAccount,
} from "./aiAccounts";

const mockDb = createMockDb();

describe("aiAccounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  it("decrypts the secret and parses meta on read", async () => {
    mockDb.select.mockResolvedValueOnce([
      {
        id: "a1",
        kind: "claude",
        label: "Claude",
        base_url: null,
        secret: "enc(sk-secret)",
        meta: '{"maxInputChars":5000}',
        created_at: 10,
      },
    ] as never);

    const accounts = await listAiAccounts();

    expect(accounts).toEqual([
      {
        id: "a1",
        kind: "claude",
        label: "Claude",
        baseUrl: null,
        secret: "sk-secret",
        meta: { maxInputChars: 5000 },
        createdAt: 10,
      },
    ]);
  });

  it("returns no secret when the stored value cannot be decrypted", async () => {
    mockDb.select.mockResolvedValueOnce([
      { id: "a1", kind: "openai", label: "OpenAI", base_url: null, secret: "garbage", meta: "not json", created_at: 1 },
    ] as never);

    const account = await getAiAccount("a1");

    expect(account?.secret).toBeNull();
    expect(account?.meta).toEqual({});
  });

  describe("accounts without their secrets, for the settings page", () => {
    const stored = (overrides: Record<string, unknown> = {}) => ({
      id: "a1",
      kind: "claude",
      label: "Claude",
      base_url: null,
      secret: "enc(sk-secret)",
      meta: "{}",
      created_at: 10,
      ...overrides,
    });

    it("never carries the key, in clear or encrypted", async () => {
      mockDb.select.mockResolvedValueOnce([stored()] as never);

      const [info] = await listAiAccountInfos();

      expect(info).toMatchObject({ id: "a1", kind: "claude", label: "Claude", baseUrl: null, hasSecret: true, meta: {} });
      expect("secret" in info!).toBe(false);
      expect(JSON.stringify(info)).not.toContain("sk-secret");
    });

    it("says whether a usable key is saved", async () => {
      mockDb.select.mockResolvedValueOnce([
        stored({ id: "none", secret: null }),
        stored({ id: "broken", secret: "garbage" }),
        stored({ id: "ok" }),
      ] as never);

      const infos = await listAiAccountInfos();

      expect(infos.map((i) => [i.id, i.hasSecret])).toEqual([
        ["none", false],
        ["broken", false],
        ["ok", true],
      ]);
    });

    it("changes its revision when the key or the address changes, and only then", async () => {
      const revisionOf = async (row: Record<string, unknown>) => {
        mockDb.select.mockResolvedValueOnce([row] as never);
        return (await getAiAccountInfo("a1"))!.revision;
      };

      const base = await revisionOf(stored());
      expect(await revisionOf(stored())).toBe(base);
      expect(await revisionOf(stored({ label: "Altro nome", meta: '{"maxInputChars":1}' }))).toBe(base);
      expect(await revisionOf(stored({ secret: "enc(sk-other)" }))).not.toBe(base);
      expect(await revisionOf(stored({ secret: null }))).not.toBe(base);
      expect(await revisionOf(stored({ base_url: "http://localhost:1234" }))).not.toBe(base);
    });

    it("returns null for a missing account", async () => {
      expect(await getAiAccountInfo("missing")).toBeNull();
    });
  });

  describe("deleting an account that came from the old settings", () => {
    it.each([
      ["claude", "claude_api_key"],
      ["openai", "openai_api_key"],
      ["gemini", "gemini_api_key"],
    ] as const)("removes the old copy of the %s key too", async (kind, setting) => {
      await deleteAiAccount(legacyAiAccountId(kind));

      expect(mockDb.execute).toHaveBeenCalledWith("DELETE FROM ai_accounts WHERE id = $1", [`legacy-${kind}`]);
      expect(mockDb.execute).toHaveBeenCalledWith("DELETE FROM settings WHERE key = $1", [setting]);
    });

    it("touches no setting for any other account", async () => {
      await deleteAiAccount("a1");
      await deleteAiAccount(legacyAiAccountId("ollama"));

      const statements = mockDb.execute.mock.calls.map((call) => (call as unknown as [string])[0]);
      expect(statements.some((sql) => sql.includes("settings"))).toBe(false);
    });
  });

  it("returns null for a missing account", async () => {
    expect(await getAiAccount("missing")).toBeNull();
  });

  it("encrypts the secret before writing and never stores it in clear", async () => {
    const created = await createAiAccount({ kind: "openai", label: "OpenAI", secret: "sk-plain" });

    expect(created.secret).toBe("sk-plain");
    const [sql, params] = mockDb.execute.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("INSERT OR IGNORE INTO ai_accounts");
    expect(params).toContain("enc(sk-plain)");
    expect(params).not.toContain("sk-plain");
  });

  it("stores a local account without a secret and trims the base URL", async () => {
    const created = await createAiAccount({ kind: "ollama", label: "Ollama", baseUrl: " http://localhost:11434 " });

    expect(created.baseUrl).toBe("http://localhost:11434");
    const [, params] = mockDb.execute.mock.calls[0] as unknown as [string, unknown[]];
    expect(params[3]).toBe("http://localhost:11434");
    expect(params[4]).toBeNull();
  });

  it("updates only the given fields", async () => {
    await updateAiAccount("a1", { label: "Nuovo nome", secret: "k2" });

    expect(mockDb.execute).toHaveBeenCalledWith(
      "UPDATE ai_accounts SET label = $1, secret = $2 WHERE id = $3",
      ["Nuovo nome", "enc(k2)", "a1"],
    );
  });

  it("clears the secret when null is passed and does nothing without changes", async () => {
    await updateAiAccount("a1", {});
    expect(mockDb.execute).not.toHaveBeenCalled();

    await updateAiAccount("a1", { secret: null });
    expect(mockDb.execute).toHaveBeenCalledWith("UPDATE ai_accounts SET secret = $1 WHERE id = $2", [null, "a1"]);
  });

  it("announces every change so caches are dropped", async () => {
    const listener = vi.fn();
    const off = onAiConfigChanged(listener);

    await createAiAccount({ kind: "gemini", label: "Gemini", secret: "k" });
    await updateAiAccount("a1", { label: "x" });
    await deleteAiAccount("a1");
    off();

    expect(listener).toHaveBeenCalledTimes(3);
    expect(mockDb.execute).toHaveBeenLastCalledWith("DELETE FROM ai_accounts WHERE id = $1", ["a1"]);
  });

  it("saves a renewed secret quietly when asked to", async () => {
    const listener = vi.fn();
    const off = onAiConfigChanged(listener);

    await updateAiAccount("a1", { secret: "renewed" }, { quiet: true });
    off();

    expect(mockDb.execute).toHaveBeenLastCalledWith("UPDATE ai_accounts SET secret = $1 WHERE id = $2", [
      "enc(renewed)",
      "a1",
    ]);
    expect(listener).not.toHaveBeenCalled();
  });
});
