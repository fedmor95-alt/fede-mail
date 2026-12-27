import { describe, it, expect, vi } from "vitest";

const createCompatible = vi.fn((opts: unknown) => ({ opts }));
vi.mock("./openaiCompatibleProvider", () => ({ createOpenAiCompatibleProvider: createCompatible }));
vi.mock("./claudeProvider", () => ({ createClaudeProvider: vi.fn((key: string, model: string) => ({ key, model })) }));

const createChatGpt = vi.fn((opts: unknown) => ({ opts }));
vi.mock("../chatgpt/provider", () => ({ createChatGptProvider: createChatGpt }));

import {
  accountCredentialMark,
  accountProblem,
  createProviderClient,
  hasAiProvider,
  registerAiProvider,
} from "./registry";
import type { AiAccount, AiAccountKind } from "../types";

/** The secret of a `chatgpt` account after a sign-in. */
const signedIn = (accessToken: string, refreshToken: string) =>
  JSON.stringify({
    version: 1,
    clientId: "oaiapp_abc",
    subject: "user-1",
    accessToken,
    refreshToken,
    idToken: null,
    tokenType: "Bearer",
    scopes: ["chatgpt.tokens.use.direct"],
    expiresAt: 2,
    savedAt: 1,
  });

function account(kind: AiAccountKind, overrides: Partial<AiAccount> = {}): AiAccount {
  return { id: `id-${kind}`, kind, label: kind, baseUrl: null, secret: null, meta: {}, createdAt: 0, ...overrides };
}

describe("provider registry", () => {
  it("has the built-in kinds, ChatGPT among them", () => {
    for (const kind of ["claude", "openai", "gemini", "ollama", "openai_compatible", "chatgpt"] as const) {
      expect(hasAiProvider(kind)).toBe(true);
    }
    expect(hasAiProvider("future_kind" as never)).toBe(false);
  });

  it("reports what an account is missing before any network call", () => {
    expect(accountProblem(account("claude"))).toBe("NOT_CONFIGURED");
    expect(accountProblem(account("claude", { secret: "k" }))).toBeNull();
    expect(accountProblem(account("ollama"))).toBeNull();
    expect(accountProblem(account("openai_compatible"))).toBe("NOT_CONFIGURED");
    expect(accountProblem(account("openai_compatible", { baseUrl: "http://x:1" }))).toBeNull();
    expect(accountProblem(account("future_kind" as never, { secret: "k" }))).toBe("NOT_CONFIGURED");
  });

  it("takes a ChatGPT account as ready only with the tokens of a sign-in", () => {
    expect(accountProblem(account("chatgpt"))).toBe("NOT_CONFIGURED");
    expect(accountProblem(account("chatgpt", { secret: "{}" }))).toBe("NOT_CONFIGURED");
    expect(accountProblem(account("chatgpt", { secret: "sk-a-pasted-key" }))).toBe("NOT_CONFIGURED");
    expect(accountProblem(account("chatgpt", { secret: signedIn("at-1", "rt-1") }))).toBeNull();
  });

  it("marks an account's credentials by its secret, but a ChatGPT one by who signed in", () => {
    expect(accountCredentialMark(account("claude", { secret: "k1" }))).toBe("k1");
    expect(accountCredentialMark(account("ollama"))).toBeNull();

    const before = accountCredentialMark(account("chatgpt", { secret: signedIn("at-1", "rt-1") }));
    const renewed = accountCredentialMark(account("chatgpt", { secret: signedIn("at-2", "rt-2") }));
    expect(before).not.toBeNull();
    // Renewed tokens are the same sign-in; nothing of them is in the mark.
    expect(renewed).toBe(before);
    expect(before).not.toContain("at-1");
    expect(before).not.toContain("rt-1");
    expect(accountCredentialMark(account("chatgpt"))).toBeNull();
  });

  it("builds the ChatGPT client by account id: the tokens are read at every call, not kept in it", async () => {
    const acc = account("chatgpt", { secret: signedIn("at-1", "rt-1") });

    await createProviderClient(acc, "gpt-plan");

    expect(createChatGpt).toHaveBeenLastCalledWith({ accountId: "id-chatgpt", model: "gpt-plan" });
  });

  it("refuses to build a client for an account that is not ready", async () => {
    await expect(createProviderClient(account("claude"), "m")).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
    await expect(createProviderClient(account("chatgpt", { secret: "{}" }), "m")).rejects.toMatchObject({
      code: "NOT_CONFIGURED",
    });
    await expect(createProviderClient(account("future_kind" as never, { secret: "k" }), "m")).rejects.toMatchObject({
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

  it("lets a kind be registered again with another factory", async () => {
    const factory = vi.fn(async () => ({ generate: vi.fn(), listModels: vi.fn(), check: vi.fn() }));
    registerAiProvider("chatgpt", factory);

    expect(hasAiProvider("chatgpt")).toBe(true);
    const acc = account("chatgpt", { secret: "{}" });
    await createProviderClient(acc, "gpt-6.1-sol");
    expect(factory).toHaveBeenCalledWith(acc, "gpt-6.1-sol");
  });
});
