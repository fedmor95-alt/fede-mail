import { describe, expect, it, vi } from "vitest";
import { AiError } from "../errors";
import { buildResponsesBody, chatGptError, createChatGptProvider } from "./provider";

const request = {
  system: "Sei un assistente per la posta.",
  messages: [
    { role: "user" as const, content: "Riassumi questa mail." },
    { role: "assistant" as const, content: "Certo." },
    { role: "user" as const, content: "Più breve." },
  ],
  maxTokens: 500,
  json: true,
};

/** Fields the plan-usage route rejects, as the documentation lists them. */
const FORBIDDEN_FIELDS = [
  "background",
  "conversation",
  "max_output_tokens",
  "max_tool_calls",
  "metadata",
  "moderation",
  "multi_agent",
  "prompt",
  "prompt_cache_retention",
  "safety_identifier",
  "temperature",
  "top_logprobs",
  "top_p",
  "truncation",
  "user",
  "previous_response_id",
];

const event = (payload: Record<string, unknown>) => `event: ${String(payload.type)}\ndata: ${JSON.stringify(payload)}\n\n`;
const delta = (text: string) => event({ type: "response.output_text.delta", delta: text });
const completed = (extra: Record<string, unknown> = {}) =>
  event({ type: "response.completed", response: { id: "resp_1", status: "completed", ...extra } });

/** An answer whose body arrives in the given pieces, each in its own chunk. */
function stream(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { "Content-Type": "text/event-stream" } });
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

interface Call {
  url: string;
  init: RequestInit;
}

function setup(answers: (Response | (() => Response | Promise<Response>))[], tokens: string[] = ["token-1"]) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const next = answers.shift();
    if (!next) throw new Error("no answer prepared");
    return typeof next === "function" ? next() : next;
  });
  const tokenRequests: ({ rejected?: string } | undefined)[] = [];
  const getAccessToken = vi.fn(async (options?: { rejected?: string }) => {
    tokenRequests.push(options);
    return tokens.length > 1 ? tokens.shift()! : tokens[0]!;
  });
  const provider = createChatGptProvider({
    accountId: "acc-1",
    model: "gpt-test",
    apiBaseUrl: "https://api.test/v1/",
    fetch,
    getAccessToken,
  });
  return { provider, calls, tokenRequests };
}

async function failure(run: Promise<unknown>): Promise<AiError> {
  try {
    await run;
  } catch (err) {
    if (err instanceof AiError) return err;
    throw err;
  }
  throw new Error("an AiError was expected");
}

describe("the request", () => {
  it("goes to the Responses API with the account's token, streaming and without storage", async () => {
    const { provider, calls } = setup([stream([delta("Ciao"), completed()])]);

    await provider.generate(request);

    const [call] = calls;
    expect(call!.url).toBe("https://api.test/v1/responses");
    expect(call!.init.method).toBe("POST");
    expect(call!.init.headers).toMatchObject({
      Authorization: "Bearer token-1",
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    });
    expect(JSON.parse(call!.init.body as string)).toEqual({
      model: "gpt-test",
      instructions: "Sei un assistente per la posta.",
      input: [
        { role: "user", content: "Riassumi questa mail." },
        { role: "assistant", content: "Certo." },
        { role: "user", content: "Più breve." },
      ],
      store: false,
      stream: true,
    });
  });

  it("carries none of the fields the route rejects, whatever the caller asked for", () => {
    const body = buildResponsesBody("gpt-test", request);

    for (const field of FORBIDDEN_FIELDS) expect(body).not.toHaveProperty(field);
    expect(Object.keys(body).sort()).toEqual(["input", "instructions", "model", "store", "stream"]);
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
  });

  it("puts the system text in instructions, never as an input item", () => {
    const body = buildResponsesBody("gpt-test", request) as { input: { role: string }[] };

    expect(body.input.every((item) => item.role === "user" || item.role === "assistant")).toBe(true);
    expect(buildResponsesBody("gpt-test", { system: "", messages: request.messages })).not.toHaveProperty("instructions");
  });

  it("asks for a model before calling anything", async () => {
    const fetch = vi.fn();
    const provider = createChatGptProvider({ accountId: "a", model: "", fetch, getAccessToken: async () => "t" });

    expect((await failure(provider.generate(request))).code).toBe("MODEL_NOT_FOUND");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("the stream", () => {
  it("passes each piece of text on as it arrives and returns the whole answer", async () => {
    const { provider } = setup([
      stream([
        event({ type: "response.created", response: { id: "resp_1" } }),
        delta("Ciao"),
        delta(", "),
        delta("mondo"),
        event({ type: "response.output_text.done", text: "Ciao, mondo" }),
        completed(),
      ]),
    ]);
    const pieces: string[] = [];
    const activity = vi.fn();

    const text = await provider.generate({ ...request, onDelta: (piece) => pieces.push(piece), onActivity: activity });

    expect(text).toBe("Ciao, mondo");
    expect(pieces).toEqual(["Ciao", ", ", "mondo"]);
    expect(activity).toHaveBeenCalled();
  });

  it("reads events cut anywhere by the network, with either line ending", async () => {
    const whole = (delta("Perché") + delta(" no") + completed()).replace(/\n/g, "\r\n");
    const bytes = new TextEncoder().encode(whole);
    // Three bytes at a time: lines, and the two bytes of "é", are split across chunks.
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 3) chunks.push(bytes.slice(i, i + 3));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const { provider } = setup([new Response(body, { status: 200 })]);

    expect(await provider.generate(request)).toBe("Perché no");
  });

  it("ignores comments, unknown events and lines that are not JSON", async () => {
    const { provider } = setup([
      stream([
        ": keep-alive\n\n",
        "data: not json\n\n",
        event({ type: "response.reasoning_summary_text.delta", delta: "thinking" }),
        delta("Ok"),
        completed(),
        "data: [DONE]\n\n",
      ]),
    ]);

    expect(await provider.generate(request)).toBe("Ok");
  });

  it("takes the text from the finished response when no delta was sent", async () => {
    const { provider } = setup([
      stream([
        completed({
          output: [
            { type: "reasoning", summary: [] },
            { type: "message", content: [{ type: "output_text", text: "Tutto insieme" }] },
          ],
        }),
      ]),
    ]);
    const pieces: string[] = [];

    expect(await provider.generate({ ...request, onDelta: (piece) => pieces.push(piece) })).toBe("Tutto insieme");
    expect(pieces).toEqual(["Tutto insieme"]);
  });

  it("fails when the plan runs out in the middle of an answer", async () => {
    const { provider } = setup([
      stream([
        delta("Ciao"),
        event({
          type: "response.failed",
          response: { status: "failed", error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } },
        }),
      ]),
    ]);
    const pieces: string[] = [];

    const error = await failure(provider.generate({ ...request, onDelta: (piece) => pieces.push(piece) }));

    expect(error.code).toBe("QUOTA_EXCEEDED");
    expect(error.message).toContain("limite di utilizzo del piano ChatGPT");
    expect(pieces).toEqual(["Ciao"]);
  });

  it("maps the other failures that arrive inside the stream", async () => {
    const failed = (code: string) =>
      setup([stream([event({ type: "response.failed", response: { error: { code, message: "x" } } })])]).provider;

    expect((await failure(failed("subscription_sharing_usage_unavailable").generate(request))).code).toBe("NETWORK_ERROR");
    expect((await failure(failed("rate_limit_exceeded").generate(request))).code).toBe("RATE_LIMITED");
    expect((await failure(failed("context_length_exceeded").generate(request))).code).toBe("CONTEXT_TOO_LONG");
    expect((await failure(failed("server_error").generate(request))).code).toBe("NETWORK_ERROR");
  });

  it("fails on an error event", async () => {
    const { provider } = setup([
      stream([delta("Ci"), event({ type: "error", code: "subscription_sharing_usage_limit_exceeded", message: "x" })]),
    ]);

    expect((await failure(provider.generate(request))).code).toBe("QUOTA_EXCEEDED");
  });

  it("does not take a stream that just ends as a finished answer", async () => {
    const { provider } = setup([stream([delta("Ciao"), delta(" a met")])]);

    const error = await failure(provider.generate(request));

    expect(error.code).toBe("NETWORK_ERROR");
    expect(error.message).toBe("La risposta di ChatGPT si è interrotta a metà.");
  });

  it("fails on an incomplete response, and reads a filtered one as a refusal", async () => {
    const incomplete = (reason: string) =>
      setup([
        stream([
          delta("Ci"),
          event({ type: "response.incomplete", response: { incomplete_details: { reason } } }),
        ]),
      ]).provider;

    expect((await failure(incomplete("max_output_tokens").generate(request))).code).toBe("BAD_RESPONSE");
    expect((await failure(incomplete("content_filter").generate(request))).code).toBe("REFUSED");
  });

  it("reads a refusal without text as a refusal", async () => {
    const { provider } = setup([
      stream([event({ type: "response.refusal.delta", delta: "I can't" }), completed()]),
    ]);

    expect((await failure(provider.generate(request))).code).toBe("REFUSED");
  });

  it("stops when the caller gives up", async () => {
    const abort = new AbortController();
    const encoder = new TextEncoder();
    // Like the HTTP plugin: the body fails as soon as the signal fires.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(delta("Ciao")));
        abort.signal.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
      },
    });
    const { provider, calls } = setup([new Response(body, { status: 200 })]);

    const run = provider.generate({ ...request, signal: abort.signal, onDelta: () => abort.abort() });

    expect((await failure(run)).code).toBe("ABORTED");
    expect(calls[0]!.init.signal).toBe(abort.signal);
  });
});

describe("errors before the stream", () => {
  const refused = (status: number, body: unknown) => failure(setup([json(status, body)]).provider.generate(request));

  it("reads the usage limit as an exhausted plan", async () => {
    const error = await refused(429, {
      error: { code: "subscription_sharing_usage_limit_exceeded", message: "Usage limit reached" },
    });

    expect(error.code).toBe("QUOTA_EXCEEDED");
    expect(error.message).toContain("Impostazioni → Utilizzo");
    expect(error.message).not.toContain("Usage limit reached");
  });

  it("explains an account that cannot use the plan from other apps", async () => {
    const error = await refused(403, { error: { code: "subscription_sharing_user_not_eligible", message: "x" } });

    expect(error.code).toBe("AUTH_ERROR");
    expect(error.message).toContain("serve un piano Plus o Pro");
  });

  it("explains a refusal for region or policy, which comes as a bare detail", async () => {
    const error = await refused(403, { detail: "Country, region, or territory not supported" });

    expect(error.code).toBe("AUTH_ERROR");
    expect(error.message).toBe(
      "ChatGPT non permette di usare il piano da qui: può dipendere dal paese o dalle regole del tuo account.",
    );
    expect(error.detail).toContain("Country, region, or territory not supported");
  });

  it("asks to sign in again when the permission is missing", async () => {
    const error = await refused(403, { error: { code: "chatpass_v2_scope_not_authorized", message: "x" } });

    expect(error.code).toBe("AUTH_ERROR");
    expect(error.message).toContain("accedi di nuovo");
  });

  it("reads an unavailable service as a network problem", async () => {
    expect((await refused(503, { detail: "Service unavailable" })).code).toBe("NETWORK_ERROR");
    expect(
      (await refused(503, { error: { code: "subscription_sharing_usage_unavailable", message: "x" } })).code,
    ).toBe("NETWORK_ERROR");
    expect((await refused(503, { error: { code: "subscription_sharing_user_unavailable" } })).code).toBe("NETWORK_ERROR");
    expect((await refused(500, "<html>oops</html>")).code).toBe("NETWORK_ERROR");
  });

  it("reads an unsupported capability as a request the plan does not take, and an unsupported model as such", async () => {
    const capability = await refused(400, {
      error: { code: "subscription_sharing_unsupported_capability", param: "tools", message: "x" },
    });
    const model = await refused(400, {
      error: { code: "subscription_sharing_unsupported_capability", param: "model", message: "x" },
    });

    expect(capability.code).toBe("BAD_RESPONSE");
    expect(model.code).toBe("MODEL_NOT_FOUND");
    expect((await refused(403, { error: { code: "subscription_sharing_route_not_supported" } })).code).toBe("BAD_RESPONSE");
  });

  it("falls back on the status for answers that name no documented code", async () => {
    expect((await refused(429, { error: { code: "rate_limit_exceeded", message: "slow down" } })).code).toBe("RATE_LIMITED");
    expect((await refused(404, { error: { code: "model_not_found", message: "no such model" } })).code).toBe("MODEL_NOT_FOUND");
    expect((await refused(400, { error: { code: "context_length_exceeded", message: "too long" } })).code).toBe("CONTEXT_TOO_LONG");
  });

  it("never shows the server's English text to the user", async () => {
    for (const [status, body] of [
      [401, { detail: "Missing bearer authentication" }],
      [403, { detail: "Forbidden by policy" }],
      [429, { error: { code: "rate_limit_exceeded", message: "Rate limit reached for requests" } }],
      [503, { detail: "Upstream routing unavailable" }],
    ] as const) {
      const { provider } = setup([json(status, body), json(status, body)], ["token-1", "token-2"]);
      const error = await failure(provider.generate(request));
      const text = "detail" in body ? body.detail : body.error.message;
      expect(error.message).not.toContain(text);
    }
  });

  it("reads a request that never leaves as a network problem", async () => {
    const { provider } = setup([
      () => {
        throw new TypeError("error sending request");
      },
    ]);

    expect((await failure(provider.generate(request))).code).toBe("NETWORK_ERROR");
  });
});

describe("a refused token", () => {
  it("is renewed once and the request repeated with the new one", async () => {
    const { provider, calls, tokenRequests } = setup(
      [json(401, { detail: "Invalid bearer token" }), stream([delta("Ok"), completed()])],
      ["token-1", "token-2"],
    );

    expect(await provider.generate(request)).toBe("Ok");
    expect(tokenRequests).toEqual([undefined, { rejected: "token-1" }]);
    expect(calls.map((c) => (c.init.headers as Record<string, string>).Authorization)).toEqual([
      "Bearer token-1",
      "Bearer token-2",
    ]);
  });

  it("ends as an expired sign-in when the new token is refused too", async () => {
    const { provider, calls } = setup(
      [
        json(401, { error: { code: "subscription_sharing_invalid_user", message: "x" } }),
        json(401, { error: { code: "subscription_sharing_invalid_user", message: "x" } }),
      ],
      ["token-1", "token-2"],
    );

    const error = await failure(provider.generate(request));

    expect(error.code).toBe("AUTH_ERROR");
    expect(error.message).toBe("ChatGPT non ha accettato l'accesso. Apri le impostazioni e accedi di nuovo.");
    expect(calls).toHaveLength(2);
  });

  it("passes on the reason when the renewal itself says the session is over", async () => {
    const fetch = vi.fn(async () => json(401, { detail: "Invalid bearer token" }));
    const getAccessToken = vi.fn(async (options?: { rejected?: string }) => {
      if (options?.rejected) throw new AiError("AUTH_ERROR", "L'accesso a ChatGPT è scaduto. Apri le impostazioni e accedi di nuovo.");
      return "token-1";
    });
    const provider = createChatGptProvider({ accountId: "a", model: "gpt-test", fetch, getAccessToken });

    const error = await failure(provider.generate(request));

    expect(error.code).toBe("AUTH_ERROR");
    expect(error.message).toContain("è scaduto");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not call the API at all without a sign-in", async () => {
    const fetch = vi.fn();
    const provider = createChatGptProvider({
      accountId: "a",
      model: "gpt-test",
      fetch,
      getAccessToken: async () => {
        throw new AiError("AUTH_ERROR", "Questo account non ha un accesso a ChatGPT.");
      },
    });

    expect((await failure(provider.generate(request))).code).toBe("AUTH_ERROR");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("listModels", () => {
  const catalogue = {
    models: [
      { slug: "gpt-big", display_name: "GPT Big", visibility: "list" },
      { slug: "gpt-hidden", display_name: "Hidden", visibility: "hide" },
      { slug: "gpt-small", display_name: "GPT Small", visibility: "list" },
      { slug: "gpt-unnamed", visibility: "list" },
      { display_name: "No slug", visibility: "list" },
      { slug: "gpt-no-visibility", display_name: "Unknown" },
      "not an object",
    ],
  };

  it("keeps the models meant to be listed, in the server's order, with their display names", async () => {
    const { provider, calls } = setup([json(200, catalogue)]);

    expect(await provider.listModels()).toEqual([
      { id: "gpt-big", label: "GPT Big" },
      { id: "gpt-small", label: "GPT Small" },
      { id: "gpt-unnamed", label: "gpt-unnamed" },
    ]);
    expect(calls[0]!.url).toBe("https://api.test/v1/models");
    expect(calls[0]!.init.method).toBe("GET");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer token-1");
  });

  it("gives an empty list for an answer in another shape", async () => {
    expect(await setup([json(200, { object: "list", data: [{ id: "gpt-4o" }] })]).provider.listModels()).toEqual([]);
  });

  it("maps a refusal like any other call", async () => {
    const { provider } = setup([json(403, { error: { code: "subscription_sharing_user_not_eligible" } })]);

    expect((await failure(provider.listModels())).code).toBe("AUTH_ERROR");
  });
});

describe("check", () => {
  it("passes when the models can be listed, without spending anything", async () => {
    const { provider, calls } = setup([json(200, { models: [] })]);

    expect(await provider.check()).toEqual({ ok: true });
    expect(calls.map((c) => c.url)).toEqual(["https://api.test/v1/models"]);
  });

  it("answers with the reason when they cannot", async () => {
    const { provider } = setup([json(403, { detail: "Region not supported" })]);

    const result = await provider.check();

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error.code).toBe("AUTH_ERROR");
  });
});

describe("chatGptError", () => {
  it("keeps what the server said in the detail, for the log", () => {
    const error = chatGptError({ status: 429, code: "subscription_sharing_usage_limit_exceeded", param: null, message: "limit" });

    expect(error.detail).toBe("HTTP 429 · subscription_sharing_usage_limit_exceeded · limit");
  });
});
