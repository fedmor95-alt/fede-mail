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
  deleteSetting: vi.fn(async (key: string) => {
    settings.delete(key);
  }),
}));

vi.mock("@/services/db/aiAccounts", () => ({
  legacyAiAccountId: (kind: string) => `legacy-${kind}`,
  // Same contract as the real one: an id that exists already is left alone.
  createAiAccount: vi.fn(async (input: Record<string, unknown>) => {
    const id = input.id as string;
    if (!created.has(id)) created.set(id, input);
    return created.get(id);
  }),
}));

import { legacyLocalAddress, migrateLegacyAiSettings } from "./legacyMigration";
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

  // Before the upgrade only the selected provider ever received mail: the
  // other keys were left over from providers the user had stopped using.
  it("puts only the provider that was selected on the lines; the others become accounts and wait", async () => {
    settings.set("ai_provider", "openai");
    settings.set("openai_api_key", "sk-openai");
    settings.set("openai_model", "gpt-6.2-sol");
    settings.set("claude_api_key", "sk-ant");
    settings.set("claude_model", "claude-opus-5-6");
    settings.set("gemini_api_key", "g-key");

    await migrateLegacyAiSettings();

    expect([...created.keys()]).toEqual(["legacy-claude", "legacy-openai", "legacy-gemini"]);
    expect(line("ai_line")).toEqual([{ accountId: "legacy-openai", model: "gpt-6.2-sol" }]);
    expect(line("ai_background_line")).toEqual([{ accountId: "legacy-openai", model: "gpt-6-luna" }]);
  });

  it("leaves the lines empty when the selected provider had no key, whatever other keys are around", async () => {
    settings.set("ai_provider", "gemini");
    settings.set("claude_api_key", "sk-ant");

    await migrateLegacyAiSettings();

    expect([...created.keys()]).toEqual(["legacy-claude"]);
    expect(line("ai_line")).toBeUndefined();
    expect(line("ai_background_line")).toBeUndefined();
    expect(settings.get("ai_accounts_migrated")).toBe("true");
  });

  // getSecureSetting hands back the stored text when it cannot decrypt it
  // (the key file was replaced): that text is not a key any provider accepts.
  it("does not turn a key that could not be decrypted into an account", async () => {
    const undecryptable = `${btoa("123456789012")}:${btoa("ciphertext-and-tag-bytes")}`;
    settings.set("ai_provider", "claude");
    settings.set("claude_api_key", undecryptable);
    settings.set("openai_api_key", "sk-openai");

    await migrateLegacyAiSettings();

    expect([...created.keys()]).toEqual(["legacy-openai"]);
    expect(JSON.stringify([...created.values()])).not.toContain(undecryptable);
    expect(line("ai_line")).toBeUndefined();
  });

  // The key file can be unreadable for one start only (an antivirus, a restore).
  it("tries again at the next start when a key could not be decrypted", async () => {
    settings.set("ai_provider", "claude");
    settings.set("claude_api_key", `${btoa("123456789012")}:${btoa("ciphertext-and-tag-bytes")}`);
    await migrateLegacyAiSettings();
    expect(settings.has("ai_accounts_migrated")).toBe(false);

    settings.set("claude_api_key", "sk-claude");
    await migrateLegacyAiSettings();

    expect([...created.keys()]).toEqual(["legacy-claude"]);
    expect(line("ai_line")).toMatchObject([{ accountId: "legacy-claude" }]);
    expect(settings.get("ai_accounts_migrated")).toBe("true");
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

  // The old provider called `<address>/v1`; the new one adds /v1 only to a bare server address.
  it.each([
    ["http://192.168.1.20:11434", "http://192.168.1.20:11434"],
    ["http://192.168.1.20:11434/", "http://192.168.1.20:11434"],
    ["http://nas.local/ollama", "http://nas.local/ollama/v1"],
    ["https://proxy.example/llm/ollama/", "https://proxy.example/llm/ollama/v1"],
    ["http://nas.local/ollama/v1", "http://nas.local/ollama/v1"],
    ["nas.local:11434/ollama", "nas.local:11434/ollama/v1"],
    ["  http://localhost:11434  ", "http://localhost:11434"],
  ])("keeps a saved local address %s pointing where it did", (saved, expected) => {
    expect(legacyLocalAddress(saved)).toBe(expected);
  });

  it("migrates a local address that has a path with the /v1 the old provider added", async () => {
    settings.set("ai_provider", "ollama");
    settings.set("ollama_server_url", "http://nas.local/ollama");

    await migrateLegacyAiSettings();

    expect(created.get("legacy-ollama")?.baseUrl).toBe("http://nas.local/ollama/v1");
  });

  it("does not invent an Ollama account from the model name alone", async () => {
    settings.set("ollama_model", "llama3.2");
    settings.set("claude_api_key", "sk-ant");

    await migrateLegacyAiSettings();

    expect([...created.keys()]).toEqual(["legacy-claude"]);
  });

  it("ignores the retired copilot provider and removes its key, which no screen could ever remove", async () => {
    settings.set("ai_provider", "copilot");
    settings.set("copilot_api_key", "ghp_token");
    settings.set("copilot_model", "openai/gpt-6");
    settings.set("openai_api_key", "sk-openai");

    await migrateLegacyAiSettings();

    expect([...created.keys()]).toEqual(["legacy-openai"]);
    expect(settings.has("copilot_api_key")).toBe(false);
    expect(line("ai_line")).toBeUndefined();
  });

  it("does not start sending mail to Claude because of an old key when GitHub Models was the choice", async () => {
    settings.set("ai_provider", "copilot");
    settings.set("claude_api_key", "sk-ant-old");

    await migrateLegacyAiSettings();

    expect([...created.keys()]).toEqual(["legacy-claude"]);
    expect(line("ai_line")).toBeUndefined();
    expect(line("ai_background_line")).toBeUndefined();
  });

  it("keeps the new automatic reading of incoming mail off for who had turned the automatic categories off", async () => {
    settings.set("claude_api_key", "sk-ant");
    settings.set("ai_auto_categorize", "false");

    await migrateLegacyAiSettings();

    expect(settings.get("ai_list_summaries")).toBe("false");
    expect(settings.get("ai_priority_inbox")).toBe("false");
  });

  it("leaves those switches alone when the user has set them, or never turned the categories off", async () => {
    settings.set("ai_auto_categorize", "false");
    settings.set("ai_list_summaries", "true");
    await migrateLegacyAiSettings();
    expect(settings.get("ai_list_summaries")).toBe("true");
    expect(settings.get("ai_priority_inbox")).toBe("false");

    settings.clear();
    settings.set("ai_auto_categorize", "true");
    await migrateLegacyAiSettings();
    expect(settings.has("ai_list_summaries")).toBe(false);
    expect(settings.has("ai_priority_inbox")).toBe(false);
  });

  it("leaves the old keys in place: each one goes when its account is deleted", async () => {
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
    settings.set("copilot_api_key", "ghp_token");
    // Accounts and main line written, then the app closed before the flag.
    await migrateLegacyAiSettings();
    settings.delete("ai_accounts_migrated");
    settings.delete("ai_background_line");
    const mainBefore = settings.get("ai_line");

    await migrateLegacyAiSettings();

    expect(created.size).toBe(2);
    expect(settings.get("ai_line")).toBe(mainBefore);
    expect(line("ai_background_line")).toEqual([{ accountId: "legacy-claude", model: "claude-haiku-5-5" }]);
    expect(settings.has("copilot_api_key")).toBe(false);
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
