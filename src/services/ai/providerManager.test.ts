import { describe, it, expect, beforeEach, vi } from "vitest";

const { createProviderClient } = vi.hoisted(() => ({ createProviderClient: vi.fn() }));
vi.mock("./providers/registry", () => ({ createProviderClient }));

import { clearProviderClients, getProviderClient } from "./providerManager";
import { notifyAiConfigChanged } from "./configEvents";
import { createMockAiProvider } from "@/test/mocks";
import type { AiAccount } from "./types";

function account(id: string): AiAccount {
  return { id, kind: "claude", label: id, baseUrl: null, secret: "k", meta: {}, createdAt: 0 };
}

describe("providerManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

  it("rebuilds the client when the account's key or address changed elsewhere", async () => {
    const first = await getProviderClient(account("a"), "m");
    const sameAgain = await getProviderClient(account("a"), "m");
    const newKey = await getProviderClient({ ...account("a"), secret: "other" }, "m");
    const newAddress = await getProviderClient({ ...account("a"), secret: "other", baseUrl: "http://x:1" }, "m");

    expect(sameAgain).toBe(first);
    expect(newKey).not.toBe(first);
    expect(newAddress).not.toBe(newKey);
  });

  it("does not cache a client that failed to build", async () => {
    createProviderClient.mockRejectedValueOnce(new Error("no factory"));
    await expect(getProviderClient(account("a"), "m")).rejects.toThrow("no factory");
    await expect(getProviderClient(account("a"), "m")).resolves.toBeDefined();
  });
});
