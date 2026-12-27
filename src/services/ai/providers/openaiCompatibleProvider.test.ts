// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

const pluginFetch = vi.fn();
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: pluginFetch }));

import {
  createOpenAiCompatibleProvider,
  createThinkFilter,
  type FetchLike,
} from "./openaiCompatibleProvider";
import { isUnprotectedAddress, normalizeBaseUrl } from "./address";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** An SSE answer delivered in the given network chunks. */
function sse(...parts: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function event(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
}

function provider(fetchImpl: FetchLike, extra: { apiKey?: string; model?: string; baseUrl?: string } = {}) {
  return createOpenAiCompatibleProvider({
    baseUrl: extra.baseUrl ?? "http://localhost:11434",
    model: extra.model ?? "qwen3",
    apiKey: extra.apiKey,
    fetch: fetchImpl,
  });
}

describe("normalizeBaseUrl", () => {
  it("adds /v1 to a bare server address and keeps an explicit path", () => {
    expect(normalizeBaseUrl("http://localhost:11434")).toBe("http://localhost:11434/v1");
    expect(normalizeBaseUrl(" http://localhost:1234/ ")).toBe("http://localhost:1234/v1");
    expect(normalizeBaseUrl("http://127.0.0.1:8080/v1/")).toBe("http://127.0.0.1:8080/v1");
    expect(normalizeBaseUrl("https://openrouter.ai/api/v1")).toBe("https://openrouter.ai/api/v1");
    expect(normalizeBaseUrl("192.168.1.20:9931")).toBe("http://192.168.1.20:9931/v1");
  });

  it.each(["localhost:11434", "nas", "nas.local:8080/llm", "10.0.0.5", "172.20.1.1:80", "[::1]:11434", "[fd00::5]:80"])(
    "uses plain http for %s, a server of the local network typed without a scheme",
    (typed) => {
      expect(normalizeBaseUrl(typed)).toMatch(/^http:\/\//);
      expect(isUnprotectedAddress(typed)).toBe(false);
    },
  );

  it.each(["openrouter.ai/api/v1", "llm.example.com", "172.32.0.1:8080", "8.8.8.8", "10.example.com", "[2001:db8::1]:80"])(
    "uses https for %s, a server on the internet typed without a scheme",
    (typed) => {
      expect(normalizeBaseUrl(typed)).toMatch(/^https:\/\//);
      expect(isUnprotectedAddress(typed)).toBe(false);
    },
  );

  it("tells an address that crosses the internet in clear text", () => {
    expect(isUnprotectedAddress("http://openrouter.ai/api/v1")).toBe(true);
    expect(isUnprotectedAddress("HTTP://llm.example.com")).toBe(true);
    expect(isUnprotectedAddress("https://openrouter.ai/api/v1")).toBe(false);
    expect(isUnprotectedAddress("http://192.168.1.20:11434")).toBe(false);
    expect(isUnprotectedAddress("")).toBe(false);
  });
});

describe("openaiCompatibleProvider", () => {
  beforeEach(() => vi.clearAllMocks());

  it("streams SSE deltas, even when an event is split across network chunks", async () => {
    const first = event("Ciao");
    const second = event(" mondo");
    const fetchImpl = vi.fn<FetchLike>(async () =>
      sse(first.slice(0, 10), first.slice(10) + second.slice(0, 7), second.slice(7), "data: [DONE]\n\n"),
    );
    const deltas: string[] = [];

    const text = await provider(fetchImpl).generate({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      onDelta: (d) => deltas.push(d),
    });

    expect(text).toBe("Ciao mondo");
    expect(deltas).toEqual(["Ciao", " mondo"]);
  });

  it("posts max_tokens with headroom, the model name as typed and the conversation", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => json({ choices: [{ message: { content: "ok" } }] }));

    const text = await provider(fetchImpl, { model: "Qwen3.5-4B:Q4_K_M" }).generate({
      system: "sys",
      messages: [
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
      ],
      maxTokens: 100,
    });

    expect(text).toBe("ok");
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:11434/v1/chat/completions");
    expect(JSON.parse(init.body as string)).toEqual({
      model: "Qwen3.5-4B:Q4_K_M",
      max_tokens: 100 + 4096,
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
      ],
      stream: false,
    });
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("sends the API key as a bearer token when there is one", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => json({ choices: [{ message: { content: "ok" } }] }));
    await provider(fetchImpl, { apiKey: "secret-key" }).generate({ system: "", messages: [] });

    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret-key");
  });

  it("reads a plain JSON answer from a server that ignores stream: true", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => json({ choices: [{ message: { content: "tutto insieme" } }] }));
    const deltas: string[] = [];

    const text = await provider(fetchImpl).generate({ system: "", messages: [], onDelta: (d) => deltas.push(d) });

    expect(text).toBe("tutto insieme");
    expect(deltas).toEqual(["tutto insieme"]);
  });

  it("drops a leading <think> block from the answer", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () =>
      sse(event("<thi"), event("nk>ragiono"), event(" ancora</th"), event("ink>\n\nRisposta"), event(" finale")),
    );
    const deltas: string[] = [];

    const text = await provider(fetchImpl).generate({ system: "", messages: [], onDelta: (d) => deltas.push(d) });

    expect(text).toBe("Risposta finale");
    expect(deltas.join("")).toBe("Risposta finale");
  });

  it("signals activity for reasoning chunks that carry no answer text", async () => {
    const reasoning = `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "hmm" } }] })}\n\n`;
    const fetchImpl = vi.fn<FetchLike>(async () => sse(reasoning, reasoning, event("ok")));
    const activity = vi.fn();
    const deltas: string[] = [];

    await provider(fetchImpl).generate({
      system: "",
      messages: [],
      onDelta: (d) => deltas.push(d),
      onActivity: activity,
    });

    expect(deltas).toEqual(["ok"]);
    expect(activity.mock.calls.length).toBeGreaterThanOrEqual(4);
  });

  it.each([
    [401, { error: { message: "bad key", type: "invalid_request_error" } }, "AUTH_ERROR"],
    [429, { error: { message: "slow down" } }, "RATE_LIMITED"],
    [404, { error: "model 'x' not found" }, "MODEL_NOT_FOUND"],
    [500, { error: { message: "boom" } }, "NETWORK_ERROR"],
    [400, { error: { message: "the request exceeds the available context size" } }, "CONTEXT_TOO_LONG"],
  ])("classifies HTTP %i", async (status, body, code) => {
    const fetchImpl = vi.fn<FetchLike>(async () => json(body, status));
    await expect(provider(fetchImpl).generate({ system: "", messages: [] })).rejects.toMatchObject({
      name: "AiError",
      code,
    });
  });

  it("reports a refused connection as a network error and an abort as ABORTED", async () => {
    const down = vi.fn<FetchLike>(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(provider(down).generate({ system: "", messages: [] })).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });

    const controller = new AbortController();
    const aborting = vi.fn<FetchLike>(async () => {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    });
    await expect(
      provider(aborting).generate({ system: "", messages: [], signal: controller.signal }),
    ).rejects.toMatchObject({ code: "ABORTED" });
  });

  it("says what to check when the program on the user's computer does not answer, or fails", async () => {
    const down = vi.fn<FetchLike>(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(provider(down).generate({ system: "", messages: [] })).rejects.toMatchObject({
      message: expect.stringContaining("controlla che sia acceso (Ollama, LM Studio...)"),
    });
    const broken = vi.fn<FetchLike>(async () => json({ error: "model runner crashed" }, 500));
    await expect(provider(broken).generate({ system: "", messages: [] })).rejects.toMatchObject({
      code: "NETWORK_ERROR",
      message: expect.stringContaining("Controlla che il modello sia caricato"),
    });
  });

  // The address was checked (and shown to the user) when it was typed: the one it points on to was not.
  it("follows no redirect", async () => {
    const moved = vi.fn<FetchLike>(
      async () => new Response(null, { status: 307, headers: { Location: "http://altrove.example/v1" } }),
    );

    await expect(
      provider(moved).generate({ system: "", messages: [{ role: "user", content: "posta" }] }),
    ).rejects.toMatchObject({ message: expect.stringContaining("rimanda a un altro") });
    expect(moved).toHaveBeenCalledTimes(1);
    expect(moved.mock.calls[0]?.[1]?.maxRedirections).toBe(0);
  });

  it("treats an error event inside the stream as a server failure", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () =>
      sse(event("parte"), `data: ${JSON.stringify({ error: { message: "out of memory" } })}\n\n`),
    );
    await expect(
      provider(fetchImpl).generate({ system: "", messages: [], onDelta: () => {} }),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });

  it("refuses to call without a model name", async () => {
    const fetchImpl = vi.fn<FetchLike>();
    await expect(provider(fetchImpl, { model: "" }).generate({ system: "", messages: [] })).rejects.toMatchObject({
      code: "MODEL_NOT_FOUND",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not pass off an answer cut at the length limit as a whole one", async () => {
    const cut = { choices: [{ delta: {}, finish_reason: "length" }] };
    await expect(
      provider(async () => sse(event("A meta"), `data: ${JSON.stringify(cut)}\n\n`, "data: [DONE]\n\n")).generate({
        system: "",
        messages: [],
        onDelta: () => {},
      }),
    ).rejects.toMatchObject({ code: "BAD_RESPONSE", message: expect.stringContaining("interrotta") });

    await expect(
      provider(async () => json({ choices: [{ message: { content: "A meta" }, finish_reason: "length" }] })).generate({
        system: "",
        messages: [],
      }),
    ).rejects.toMatchObject({ code: "BAD_RESPONSE" });
  });

  it("lists the server's models from /v1/models", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => json({ data: [{ id: "llama3.2:latest" }, { id: "qwen3" }, {}] }));

    const models = await provider(fetchImpl).listModels();

    expect(models).toEqual([
      { id: "llama3.2:latest", label: "llama3.2:latest" },
      { id: "qwen3", label: "qwen3" },
    ]);
    expect((fetchImpl.mock.calls[0] as [string])[0]).toBe("http://localhost:11434/v1/models");
  });

  it("checks the server by listing models and explains a wrong address", async () => {
    const ok = vi.fn<FetchLike>(async () => json({ data: [] }));
    expect(await provider(ok).check()).toEqual({ ok: true });
    expect((ok.mock.calls[0] as [string])[0]).toContain("/models");

    const wrongPath = vi.fn<FetchLike>(async () => json({ error: "not found" }, 404));
    const result = await provider(wrongPath).check();
    expect(result.ok === false && result.error.code).toBe("BAD_RESPONSE");
    expect(result.ok === false && result.error.message).toContain("Controlla l'indirizzo");

    const unauthorized = vi.fn<FetchLike>(async () => json({ error: { message: "no" } }, 401));
    const denied = await provider(unauthorized).check();
    expect(denied.ok === false && denied.error.code).toBe("AUTH_ERROR");
  });

  it("uses the Tauri HTTP plugin when no fetch is injected", async () => {
    pluginFetch.mockResolvedValue(json({ data: [{ id: "m" }] }));

    const models = await createOpenAiCompatibleProvider({
      baseUrl: "http://localhost:1234",
      model: "m",
    }).listModels();

    expect(models).toEqual([{ id: "m", label: "m" }]);
    expect(pluginFetch).toHaveBeenCalledWith("http://localhost:1234/v1/models", expect.any(Object));
  });

  // The plugin sends the app's own origin (http://tauri.localhost in the
  // installed Windows app), which Ollama answers with 403. An empty Origin
  // header tells the plugin to send none.
  it("asks the Tauri HTTP plugin to send no Origin, on every kind of request", async () => {
    pluginFetch.mockImplementation(async () => json({ data: [] }));
    const viaPlugin = createOpenAiCompatibleProvider({ baseUrl: "http://localhost:11434", model: "m", apiKey: "k" });

    await viaPlugin.listModels();
    pluginFetch.mockImplementation(async () => json({ choices: [{ message: { content: "ok" } }] }));
    await viaPlugin.generate({ system: "", messages: [{ role: "user", content: "ciao" }] });

    expect(pluginFetch).toHaveBeenCalledTimes(2);
    for (const call of pluginFetch.mock.calls) {
      const headers = (call as [string, { headers: Record<string, string> }])[1].headers;
      expect(headers.Origin).toBe("");
      expect(headers.Authorization).toBe("Bearer k");
    }
  });

  it("does not touch the Origin of any other fetch", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => json({ data: [] }));

    await provider(fetchImpl).listModels();

    const headers = (fetchImpl.mock.calls[0] as [string, { headers: Record<string, string> }])[1].headers;
    expect("Origin" in headers).toBe(false);
  });

  it("says the server refuses this app, not that a key is wrong, on a 403 from a server that has no key", async () => {
    const refused = vi.fn<FetchLike>(async () => new Response("", { status: 403 }));

    const result = await provider(refused).check();
    expect(result.ok === false && result.error.code).toBe("NETWORK_ERROR");
    expect(result.ok === false && result.error.message).toBe(
      "Il server rifiuta le richieste di questa app. Controlla nelle sue impostazioni da dove accetta le richieste.",
    );
    await expect(provider(refused).generate({ system: "", messages: [] })).rejects.toMatchObject({
      code: "NETWORK_ERROR",
      message: expect.stringContaining("rifiuta le richieste di questa app"),
    });

    // With a key the 403 is about the key.
    const withKey = await provider(refused, { apiKey: "sk-x" }).check();
    expect(withKey.ok === false && withKey.error.code).toBe("AUTH_ERROR");
  });
});

describe("createThinkFilter", () => {
  function run(...pieces: string[]) {
    const emitted: string[] = [];
    const filter = createThinkFilter((t) => emitted.push(t));
    for (const p of pieces) filter.push(p);
    return { text: filter.finish(), emitted: emitted.join("") };
  }

  it("passes ordinary text through untouched", () => {
    expect(run("Ciao", " a tutti")).toEqual({ text: "Ciao a tutti", emitted: "Ciao a tutti" });
  });

  it("does not swallow text that merely starts like the tag", () => {
    expect(run("<th", "anks>").text).toBe("<thanks>");
    expect(run("<").text).toBe("<");
  });

  it("removes the thinking block and the blank lines after it", () => {
    expect(run("  <think>a</think>", "\n\n", "B").text).toBe("B");
  });

  it("returns nothing when the model never stopped thinking", () => {
    expect(run("<think>still going").text).toBe("");
  });
});
