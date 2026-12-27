import { describe, it, expect } from "vitest";
import { AiError, aiErrorMessage, aiErrorMessageForCode, toAiError, type AiErrorCode } from "./errors";

function httpError(status: number, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(`${status} error from generateContent`), { status, ...extra });
}

describe("toAiError", () => {
  it.each<[number, AiErrorCode]>([
    [401, "AUTH_ERROR"],
    [403, "AUTH_ERROR"],
    [402, "QUOTA_EXCEEDED"],
    [404, "MODEL_NOT_FOUND"],
    [408, "TIMEOUT"],
    [413, "CONTEXT_TOO_LONG"],
    [429, "RATE_LIMITED"],
    [500, "NETWORK_ERROR"],
    [503, "NETWORK_ERROR"],
    [529, "NETWORK_ERROR"],
    [504, "TIMEOUT"],
    [400, "BAD_RESPONSE"],
    [418, "BAD_RESPONSE"],
  ])("maps HTTP %i to %s", (status, code) => {
    expect(toAiError(httpError(status)).code).toBe(code);
  });

  it("does not read 'rate' inside a URL as a rate limit", () => {
    // Every Gemini error mentions ...:generateContent
    const err = Object.assign(new Error("got status 500 calling models/x:generateContent"), { status: 500 });
    expect(toAiError(err, "gemini").code).toBe("NETWORK_ERROR");
  });

  it("tells an exhausted quota from a rate limit by the error code", () => {
    expect(toAiError(httpError(429, { code: "insufficient_quota" }), "openai").code).toBe("QUOTA_EXCEEDED");
    expect(toAiError(httpError(429, { code: "rate_limit_exceeded" }), "openai").code).toBe("RATE_LIMITED");
    expect(
      toAiError(httpError(429, { code: "subscription_sharing_usage_limit_exceeded" }), "chatgpt").code,
    ).toBe("QUOTA_EXCEEDED");
    const lowBalance = Object.assign(new Error("Your credit balance is too low to access the API"), { status: 400 });
    expect(toAiError(lowBalance, "claude").code).toBe("QUOTA_EXCEEDED");
    expect(
      toAiError(httpError(403, { error: { type: "error", error: { type: "billing_error" } } }), "claude").code,
    ).toBe("QUOTA_EXCEEDED");
  });

  it("recognises an over-long prompt", () => {
    expect(toAiError(httpError(400, { code: "context_length_exceeded" }), "openai").code).toBe("CONTEXT_TOO_LONG");
    const llamaCpp = Object.assign(new Error("the request exceeds the available context size"), { status: 400 });
    expect(toAiError(llamaCpp, "openai_compatible").code).toBe("CONTEXT_TOO_LONG");
    const claude = Object.assign(new Error("prompt is too long: 250000 tokens > 200000 maximum"), { status: 400 });
    expect(toAiError(claude, "claude").code).toBe("CONTEXT_TOO_LONG");
  });

  it("recognises an unknown model reported as a bad request", () => {
    expect(toAiError(httpError(400, { code: "model_not_found" }), "openai").code).toBe("MODEL_NOT_FOUND");
  });

  it("reads a Gemini invalid key (sent as 400) as an auth error", () => {
    const err = Object.assign(new Error('{"error":{"message":"API key not valid. Please pass a valid API key."}}'), {
      status: 400,
    });
    expect(toAiError(err, "gemini").code).toBe("AUTH_ERROR");
    expect(toAiError(err, "openai").code).toBe("BAD_RESPONSE");
  });

  it("maps errors without a status to a network error", () => {
    expect(toAiError(new TypeError("Failed to fetch")).code).toBe("NETWORK_ERROR");
    expect(toAiError("error sending request for url").code).toBe("NETWORK_ERROR");
    expect(toAiError(undefined).code).toBe("NETWORK_ERROR");
  });

  it("maps aborts and timeouts by error name", () => {
    expect(toAiError(new DOMException("stop", "AbortError")).code).toBe("ABORTED");
    expect(toAiError(new DOMException("slow", "TimeoutError")).code).toBe("TIMEOUT");
  });

  it("keeps an AiError as it is and stores the original wording as detail", () => {
    const original = new AiError("REFUSED");
    expect(toAiError(original)).toBe(original);
    expect(toAiError(httpError(401)).detail).toContain("401");
  });
});

describe("aiErrorMessage", () => {
  const codes: AiErrorCode[] = [
    "NOT_CONFIGURED",
    "AUTH_ERROR",
    "RATE_LIMITED",
    "QUOTA_EXCEEDED",
    "DAILY_LIMIT",
    "NETWORK_ERROR",
    "REFUSED",
    "MODEL_NOT_FOUND",
    "CONTEXT_TOO_LONG",
    "TIMEOUT",
    "ABORTED",
    "BAD_RESPONSE",
  ];

  it("has one distinct Italian sentence per code", () => {
    const sentences = codes.map(aiErrorMessageForCode);
    expect(new Set(sentences).size).toBe(codes.length);
    for (const s of sentences) expect(s).toMatch(/\.$/);
  });

  it("uses the sentences agreed for keys and limits", () => {
    expect(aiErrorMessage(new AiError("AUTH_ERROR"))).toBe("La chiave non è valida o è scaduta.");
    expect(aiErrorMessage(new AiError("QUOTA_EXCEEDED"))).toBe(
      "Hai raggiunto il limite di utilizzo di questo account.",
    );
  });

  it("never shows the provider's English text", () => {
    const raw = Object.assign(new Error("Incorrect API key provided: sk-abc"), { status: 401 });
    expect(aiErrorMessage(raw)).toBe("La chiave non è valida o è scaduta.");
    expect(aiErrorMessage(new Error("boom"))).toBe(aiErrorMessageForCode("NETWORK_ERROR"));
  });

  it("keeps a more precise sentence given by the thrower", () => {
    expect(aiErrorMessage(new AiError("QUOTA_EXCEEDED", "Limite giornaliero raggiunto."))).toBe(
      "Limite giornaliero raggiunto.",
    );
  });
});
