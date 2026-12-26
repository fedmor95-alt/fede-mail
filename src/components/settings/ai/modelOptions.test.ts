import { describe, it, expect, beforeEach, vi } from "vitest";

const { getProviderClient, saved } = vi.hoisted(() => ({
  getProviderClient: vi.fn(),
  saved: new Map<string, unknown>(),
}));
vi.mock("@/services/ai/providerManager", () => ({ getProviderClient }));
// The list is asked with the account read by id: the page only has it without its key.
vi.mock("@/services/db/aiAccounts", () => ({ getAiAccount: vi.fn(async (id: string) => saved.get(id) ?? null) }));

import {
  clearModelOptionsCache,
  knownModelOptions,
  loadModelOptions,
  mergeModelOptions,
  optionsWithCurrent,
} from "./modelOptions";
import { PROVIDER_MODELS } from "@/services/ai/types";
import { getAiAccount } from "@/services/db/aiAccounts";
import { createMockAiAccount, createMockAiAccountInfo } from "@/test/mocks";
import type { AiAccount, AiAccountInfo } from "@/services/ai/types";

/** Saves the account and returns what the settings page holds of it. */
function aiAccount(overrides: Partial<AiAccount> = {}, revision = "r1"): AiAccountInfo {
  const account = createMockAiAccount(overrides);
  saved.set(account.id, account);
  return createMockAiAccountInfo({
    id: account.id,
    kind: account.kind,
    label: account.label,
    baseUrl: account.baseUrl,
    hasSecret: account.secret !== null,
    revision,
  });
}

function client(models: string[] | Error) {
  return {
    generate: vi.fn(),
    check: vi.fn(),
    listModels: vi.fn(async () => {
      if (models instanceof Error) throw models;
      return models.map((id) => ({ id, label: id }));
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearModelOptionsCache();
  saved.clear();
});

describe("model options", () => {
  it("keeps curated models first and adds what only the provider lists", () => {
    const curated = [{ id: "a", label: "A (veloce)" }];
    const merged = mergeModelOptions(curated, [
      { id: "b", label: "b" },
      { id: "a", label: "a" },
      { id: "", label: "" },
      { id: "b", label: "b" },
    ]);
    expect(merged).toEqual([
      { id: "a", label: "A (veloce)" },
      { id: "b", label: "b" },
    ]);
  });

  it("always shows the saved model, also when no list has it", () => {
    const options = [{ id: "a", label: "A" }];
    expect(optionsWithCurrent(options, "a")).toBe(options);
    expect(optionsWithCurrent(options, "")).toBe(options);
    expect(optionsWithCurrent(options, "old-model")).toEqual([...options, { id: "old-model", label: "old-model" }]);
  });

  it("asks the provider once per account and remembers the answer", async () => {
    const live = client(["claude-haiku-5-5", "claude-new-7"]);
    getProviderClient.mockResolvedValue(live);
    const account = aiAccount();

    const first = await loadModelOptions(account);
    const second = await loadModelOptions({ ...account });

    expect(first).toEqual([...PROVIDER_MODELS.claude, { id: "claude-new-7", label: "claude-new-7" }]);
    expect(second).toBe(first);
    expect(live.listModels).toHaveBeenCalledTimes(1);
  });

  it("builds the client from the saved account, read by id for the call only", async () => {
    getProviderClient.mockResolvedValue(client(["x"]));
    const info = aiAccount({ id: "a7", secret: "sk-live" });

    await loadModelOptions(info);

    expect("secret" in info).toBe(false);
    expect(getAiAccount).toHaveBeenCalledWith("a7");
    expect(getProviderClient.mock.calls[0]?.[0]).toBe(saved.get("a7"));
  });

  it("asks again when the account's key or address changed", async () => {
    getProviderClient.mockResolvedValue(client(["x"]));
    await loadModelOptions(aiAccount());
    await loadModelOptions(aiAccount({ secret: "key-2" }, "r2"));
    expect(getProviderClient).toHaveBeenCalledTimes(2);
  });

  it("falls back to the curated list when the provider cannot be reached, and retries next time", async () => {
    getProviderClient.mockResolvedValueOnce(client(new Error("offline")));
    const account = aiAccount();

    expect(await loadModelOptions(account)).toEqual(PROVIDER_MODELS.claude);

    getProviderClient.mockResolvedValueOnce(client(["claude-new-7"]));
    expect(await loadModelOptions(account)).toContainEqual({ id: "claude-new-7", label: "claude-new-7" });
  });

  it("does not call a provider for an account without its key, or one that was deleted meanwhile", async () => {
    expect(await loadModelOptions(aiAccount({ secret: null }))).toEqual(PROVIDER_MODELS.claude);

    const gone = aiAccount({ id: "gone" });
    saved.delete("gone");
    expect(await loadModelOptions(gone)).toEqual(PROVIDER_MODELS.claude);

    expect(getProviderClient).not.toHaveBeenCalled();
  });

  it("knows what a provider listed only after it has answered, and only for the account as it is", async () => {
    getProviderClient.mockResolvedValue(client(["qwen3:8b", "llama3.2"]));
    const account = aiAccount({ id: "l", kind: "ollama", secret: null, baseUrl: "http://localhost:11434" });
    expect(knownModelOptions(account)).toBeNull();

    await loadModelOptions(account);

    expect(knownModelOptions(account)?.map((m) => m.id)).toEqual(["qwen3:8b", "llama3.2"]);
    // The address changed: what the old server listed says nothing about the new one.
    expect(knownModelOptions({ ...account, revision: "r2" })).toBeNull();
    expect(getProviderClient).toHaveBeenCalledTimes(1);
  });

  it("knows no list when the provider did not answer, listed nothing, or was not asked", async () => {
    getProviderClient.mockResolvedValueOnce(client(new Error("offline")));
    const offline = aiAccount({ id: "off", kind: "ollama", secret: null, baseUrl: "http://localhost:11434" });
    await loadModelOptions(offline);
    expect(knownModelOptions(offline)).toBeNull();

    getProviderClient.mockResolvedValueOnce(client([]));
    const empty = aiAccount({ id: "empty", kind: "ollama", secret: null, baseUrl: "http://localhost:11435" });
    await loadModelOptions(empty);
    expect(knownModelOptions(empty)).toBeNull();

    // Curated models are not the provider's answer.
    const noKey = aiAccount({ id: "nokey", secret: null });
    await loadModelOptions(noKey);
    expect(knownModelOptions(noKey)).toBeNull();
  });

  it("lists a local server's models as they are", async () => {

    getProviderClient.mockResolvedValue(client(["qwen3:8b", "llama3.2"]));
    const options = await loadModelOptions(aiAccount({ id: "l", kind: "ollama", secret: null, baseUrl: "http://localhost:11434" }));
    expect(options.map((m) => m.id)).toEqual(["qwen3:8b", "llama3.2"]);
  });
});
