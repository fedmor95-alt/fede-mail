import { describe, it, expect, beforeEach, vi } from "vitest";

const { getProviderClient } = vi.hoisted(() => ({ getProviderClient: vi.fn() }));
vi.mock("@/services/ai/providerManager", () => ({ getProviderClient }));

import {
  clearModelOptionsCache,
  loadModelOptions,
  mergeModelOptions,
  optionsWithCurrent,
} from "./modelOptions";
import { PROVIDER_MODELS } from "@/services/ai/types";
import { createMockAiAccount as aiAccount } from "@/test/mocks";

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

  it("asks again when the account's key or address changed", async () => {
    getProviderClient.mockResolvedValue(client(["x"]));
    await loadModelOptions(aiAccount());
    await loadModelOptions(aiAccount({ secret: "key-2" }));
    expect(getProviderClient).toHaveBeenCalledTimes(2);
  });

  it("falls back to the curated list when the provider cannot be reached, and retries next time", async () => {
    getProviderClient.mockResolvedValueOnce(client(new Error("offline")));
    const account = aiAccount();

    expect(await loadModelOptions(account)).toEqual(PROVIDER_MODELS.claude);

    getProviderClient.mockResolvedValueOnce(client(["claude-new-7"]));
    expect(await loadModelOptions(account)).toContainEqual({ id: "claude-new-7", label: "claude-new-7" });
  });

  it("does not call a provider for an account without its key", async () => {
    expect(await loadModelOptions(aiAccount({ secret: null }))).toEqual(PROVIDER_MODELS.claude);
    expect(getProviderClient).not.toHaveBeenCalled();
  });

  it("lists a local server's models as they are", async () => {
    getProviderClient.mockResolvedValue(client(["qwen3:8b", "llama3.2"]));
    const options = await loadModelOptions(aiAccount({ id: "l", kind: "ollama", secret: null, baseUrl: "http://localhost:11434" }));
    expect(options.map((m) => m.id)).toEqual(["qwen3:8b", "llama3.2"]);
  });
});
