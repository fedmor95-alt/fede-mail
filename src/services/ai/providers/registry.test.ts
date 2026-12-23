import { describe, it, expect, vi } from "vitest";

const createCompatible = vi.fn((opts: unknown) => ({ opts }));
vi.mock("./openaiCompatibleProvider", () => ({ createOpenAiCompatibleProvider: createCompatible }));
vi.mock("./claudeProvider", () => ({ createClaudeProvider: vi.fn((key: string, model: string) => ({ key, model })) }));

import { accountProblem, createProviderClient, hasAiProvider, registerAiProvider } from "./registry";
import type { AiAccount, AiAccountKind } from "../types";

function account(kind: AiAccountKind, overrides: Partial<AiAccount> = {}): AiAccount {
  return { id: `id-${kind}`, kind, label: kind, baseUrl: null, secret: null, meta: {}, createdAt: 0, ...overrides };
}

describe("provider registry", () => {
  it("has the built-in kinds and leaves the chatgpt slot empty", () => {
    for (const kind of ["claude", "openai", "gemini", "ollama", "openai_compatible"] as const) {
      expect(hasAiProvider(kind)).toBe(true);
    }
    expect(hasAiProvider("chatgpt")).toBe(false);
  });

  it("reports what an account is missing before any network call", () => {
    expect(accountProblem(account("claude"))).toBe("NOT_CONFIGURED");
    expect(accountProblem(account("claude", { secret: "k" }))).toBeNull();
    expect(accountProblem(account("ollama"))).toBeNull();
    expect(accountProblem(account("openai_compatible"))).toBe("NOT_CONFIGURED");
    expect(accountProblem(account("openai_compatible", { baseUrl: "http://x:1" }))).toBeNull();
    expect(accountProblem(account("chatgpt", { secret: "{}" }))).toBe("NOT_CONFIGURED");
  });

  it("refuses to build a client for an account that is not ready", async () => {
    await expect(createProviderClient(account("claude"), "m")).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
    await expect(createProviderClient(account("chatgpt", { secret: "{}" }), "m")).rejects.toMatchObject({
      code: "NOT_CONFIGURED",
    });
  });

  it("builds cloud clients with the account's key and the step's model", async () => {
    const client = await createProviderClient(account("claude", { secret: "sk" }), "claude-opus-5-6");
    expect(client).toEqual({ key: "sk", model: "claude-opus-5-6" });
  });

  it("points Ollama at its default address and passes model names through untouched", async () => {
    await createProviderClient(account("ollama"), "My Model:latest");
    expect(createCompatible).toHaveBeenLastCalledWith({
      kind: "ollama",
      baseUrl: "http://localhost:11434",
      apiKey: null,
      model: "My Model:latest",
    });

    await createProviderClient(account("openai_compatible", { baseUrl: "http://lan:8080", secret: "k" }), "x");
    expect(createCompatible).toHaveBeenLastCalledWith({
      kind: "openai_compatible",
      baseUrl: "http://lan:8080",
      apiKey: "k",
      model: "x",
    });
  });

  it("lets another unit register a kind later", async () => {
    const factory = vi.fn(async () => ({ generate: vi.fn(), listModels: vi.fn(), check: vi.fn() }));
    registerAiProvider("chatgpt", factory);

    expect(hasAiProvider("chatgpt")).toBe(true);
    const acc = account("chatgpt", { secret: "{}" });
    await createProviderClient(acc, "gpt-6.1-sol");
    expect(factory).toHaveBeenCalledWith(acc, "gpt-6.1-sol");
  });
});
