import { describe, it, expect, beforeEach, vi } from "vitest";

const { settings, created } = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  created: new Map<string, Record<string, unknown>>(),
}));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  // The real one decrypts; here keys are stored as they are.
  getSecureSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    settings.set(key, value);
  }),
}));

vi.mock("@/services/db/aiAccounts", () => ({
  // Same contract as the real one: an id that exists already is left alone.
  createAiAccount: vi.fn(async (input: Record<string, unknown>) => {
    const id = input.id as string;
    if (!created.has(id)) created.set(id, input);
    return created.get(id);
  }),
}));

import { migrateLegacyAiSettings } from "./legacyMigration";
import { createAiAccount } from "@/services/db/aiAccounts";

function line(key: "ai_line" | "ai_background_line") {
  const raw = settings.get(key);
  return raw === undefined ? undefined : (JSON.parse(raw) as { accountId: string; model: string }[]);
}

describe("migrateLegacyAiSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.clear();
    created.clear();
  });

  it("creates nothing when no provider was ever set up", async () => {
    settings.set("ai_enabled", "true");

    await migrateLegacyAiSettings();

    expect(createAiAccount).not.toHaveBeenCalled();
    expect(line("ai_line")).toBeUndefined();
    expect(line("ai_background_line")).toBeUndefined();
    expect(settings.get("ai_accounts_migrated")).toBe("true");
  });

  it("turns a single Claude key into one account on both lines", async () => {
    settings.set("claude_api_key", "sk-ant-secret");

    await migrateLegacyAiSettings();

    expect(created.get("legacy-claude")).toEqual({
      id: "legacy-claude",
      kind: "claude",
      label: "Claude",
      secret: "sk-ant-secret",
    });
    expect(line("ai_line")).toEqual([{ accountId: "legacy-claude", model: "claude-haiku-5-5" }]);
    expect(line("ai_background_line")).toEqual([{ accountId: "legacy-claude", model: "claude-haiku-5-5" }]);
  });

  it("puts the active provider first with its saved model, the others after with their defaults", async () => {
    settings.set("ai_provider", "openai");
    settings.set("openai_api_key", "sk-openai");
    settings.set("openai_model", "gpt-6.2-sol");
    settings.set("claude_api_key", "sk-ant");
    settings.set("claude_model", "claude-opus-5-6");
    settings.set("gemini_api_key", "g-key");

    await migrateLegacyAiSettings();

    expect(line("ai_line")).toEqual([
      { accountId: "legacy-openai", model: "gpt-6.2-sol" },
      { accountId: "legacy-claude", model: "claude-haiku-5-5" },
      { accountId: "legacy-gemini", model: "gemini-3.8-flash" },
    ]);
    expect(line("ai_background_line")).toEqual([
      { accountId: "legacy-openai", model: "gpt-6-luna" },
      { accountId: "legacy-claude", model: "claude-haiku-5-5" },
      { accountId: "legacy-gemini", model: "gemini-3.5-flash-lite" },
    ]);
  });

  it("replaces a saved model that no longer exists with the default", async () => {
    settings.set("ai_provider", "gemini");
    settings.set("gemini_api_key", "g-key");
    settings.set("gemini_model", "gemini-1.0-retired");

    await migrateLegacyAiSettings();

    expect(line("ai_line")).toEqual([{ accountId: "legacy-gemini", model: "gemini-3.8-flash" }]);
  });

  it("creates an Ollama account only when its address was saved, with the same local model on both lines", async () => {
    settings.set("ai_provider", "ollama");
    settings.set("ollama_server_url", "http://192.168.1.20:11434");
    settings.set("ollama_model", "qwen3:8b");

    await migrateLegacyAiSettings();

    expect(created.get("legacy-ollama")).toEqual({
      id: "legacy-ollama",
      kind: "ollama",
      label: "Ollama",
      baseUrl: "http://192.168.1.20:11434",
    });
    expect(line("ai_line")).toEqual([{ accountId: "legacy-ollama", model: "qwen3:8b" }]);
    expect(line("ai_background_line")).toEqual([{ accountId: "legacy-ollama", model: "qwen3:8b" }]);
  });

  it("does not invent an Ollama account from the model name alone", async () => {
    settings.set("ollama_model", "llama3.2");
    settings.set("claude_api_key", "sk-ant");

    await migrateLegacyAiSettings();

    expect([...created.keys()]).toEqual(["legacy-claude"]);
  });

  it("ignores the retired copilot provider and its key", async () => {
    settings.set("ai_provider", "copilot");
    settings.set("copilot_api_key", "ghp_token");
    settings.set("copilot_model", "openai/gpt-6");
    settings.set("openai_api_key", "sk-openai");

    await migrateLegacyAiSettings();

    expect([...created.keys()]).toEqual(["legacy-openai"]);
    expect(line("ai_line")).toEqual([{ accountId: "legacy-openai", model: "gpt-6-luna" }]);
  });

  it("leaves the old keys in place", async () => {
    settings.set("claude_api_key", "sk-ant");
    settings.set("ai_provider", "claude");

    await migrateLegacyAiSettings();

    expect(settings.get("claude_api_key")).toBe("sk-ant");
    expect(settings.get("ai_provider")).toBe("claude");
  });

  it("runs once: a second start changes nothing, even after the user edited the line", async () => {
    settings.set("claude_api_key", "sk-ant");
    await migrateLegacyAiSettings();
    settings.set("ai_line", "[]");
    settings.set("openai_api_key", "sk-added-later");

    await migrateLegacyAiSettings();

    expect(createAiAccount).toHaveBeenCalledTimes(1);
    expect(settings.get("ai_line")).toBe("[]");
  });

  it("finishes cleanly when a first run stopped half way", async () => {
    settings.set("claude_api_key", "sk-ant");
    settings.set("openai_api_key", "sk-openai");
    // Accounts and main line written, then the app closed before the flag.
    await migrateLegacyAiSettings();
    settings.delete("ai_accounts_migrated");
    settings.delete("ai_background_line");
    const mainBefore = settings.get("ai_line");

    await migrateLegacyAiSettings();

    expect(created.size).toBe(2);
    expect(settings.get("ai_line")).toBe(mainBefore);
    expect(line("ai_background_line")).toHaveLength(2);
    expect(settings.get("ai_accounts_migrated")).toBe("true");
  });

  it("never throws and retries at the next start when the database fails", async () => {
    settings.set("claude_api_key", "sk-ant-secret");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(createAiAccount).mockRejectedValueOnce(new Error("disk full: sk-ant-secret"));

    await expect(migrateLegacyAiSettings()).resolves.toBeUndefined();

    expect(settings.has("ai_accounts_migrated")).toBe(false);
    expect(JSON.stringify(error.mock.calls)).not.toContain("sk-ant-secret");
    error.mockRestore();

    await migrateLegacyAiSettings();
    expect(settings.get("ai_accounts_migrated")).toBe("true");
    expect(created.has("legacy-claude")).toBe(true);
  });
});
