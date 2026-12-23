import { describe, it, expect, beforeEach, vi } from "vitest";

const { createProviderClient } = vi.hoisted(() => ({ createProviderClient: vi.fn() }));
vi.mock("./providers/registry", () => ({ createProviderClient }));

const settings = new Map<string, string>();
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  getSecureSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
}));

import { clearProviderClients, getActiveProvider, getProviderClient, isAiAvailable } from "./providerManager";
import { notifyAiConfigChanged } from "./configEvents";
import { createMockAiProvider } from "@/test/mocks";
import type { AiAccount } from "./types";

function account(id: string): AiAccount {
  return { id, kind: "claude", label: id, baseUrl: null, secret: "k", meta: {}, createdAt: 0 };
}

describe("providerManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.clear();
    clearProviderClients();
    createProviderClient.mockImplementation(async () => createMockAiProvider());
  });

  it("keeps one client per account and model", async () => {
    const a = await getProviderClient(account("a"), "m1");
    const again = await getProviderClient(account("a"), "m1");
    const otherModel = await getProviderClient(account("a"), "m2");
    const otherAccount = await getProviderClient(account("b"), "m1");

    expect(again).toBe(a);
    expect(otherModel).not.toBe(a);
    expect(otherAccount).not.toBe(a);
    expect(createProviderClient).toHaveBeenCalledTimes(3);
  });

  it("rebuilds clients after clearProviderClients and after a configuration change", async () => {
    const first = await getProviderClient(account("a"), "m");
    clearProviderClients();
    const second = await getProviderClient(account("a"), "m");
    notifyAiConfigChanged();
    const third = await getProviderClient(account("a"), "m");

    expect(second).not.toBe(first);
    expect(third).not.toBe(second);
  });

  it("does not cache a client that failed to build", async () => {
    createProviderClient.mockRejectedValueOnce(new Error("no factory"));
    await expect(getProviderClient(account("a"), "m")).rejects.toThrow("no factory");
    await expect(getProviderClient(account("a"), "m")).resolves.toBeDefined();
  });

  describe("single-provider settings (transitional)", () => {
    it("serves the saved provider through the new clients", async () => {
      settings.set("ai_provider", "openai");
      settings.set("openai_api_key", "sk");
      settings.set("openai_model", "gpt-6.2-sol");
      const client = createMockAiProvider("risposta");
      createProviderClient.mockResolvedValue(client);

      const provider = await getActiveProvider();
      const text = await provider.complete({ systemPrompt: "sys", userContent: "ciao", maxTokens: 10 });

      expect(text).toBe("risposta");
      expect(createProviderClient).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "openai", secret: "sk" }),
        "gpt-6.2-sol",
      );
      expect(client.generate).toHaveBeenCalledWith({
        system: "sys",
        messages: [{ role: "user", content: "ciao" }],
        maxTokens: 10,
      });
      expect(await provider.testConnection()).toBe(true);
    });

    it("treats the retired copilot provider as not configured", async () => {
      settings.set("ai_provider", "copilot");
      settings.set("copilot_api_key", "ghp");

      await expect(getActiveProvider()).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
      expect(await isAiAvailable()).toBe(false);
    });

    it("is unavailable when the master switch is off", async () => {
      settings.set("claude_api_key", "k");
      expect(await isAiAvailable()).toBe(true);
      settings.set("ai_enabled", "false");
      expect(await isAiAvailable()).toBe(false);
    });
  });
});
