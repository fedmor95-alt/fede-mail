import { describe, it, expect, beforeEach, vi } from "vitest";

const mockGenerate = vi.fn();
const mockGenerateStream = vi.fn();
const mockList = vi.fn();
const constructed: unknown[] = [];

vi.mock("@google/genai", () => ({
  ThinkingLevel: { LOW: "LOW" },
  GoogleGenAI: class MockGenAI {
    models = { generateContent: mockGenerate, generateContentStream: mockGenerateStream, list: mockList };
    constructor(opts: unknown) {
      constructed.push(opts);
    }
  },
}));

import { createGeminiProvider } from "./geminiProvider";

function iterate<T>(...items: T[]) {
  return (async function* () {
    for (const item of items) yield item;
  })();
}

describe("geminiProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    constructed.length = 0;
  });

  it("streams deltas and returns the full text", async () => {
    mockGenerateStream.mockResolvedValue(iterate({ text: "Uno " }, { text: undefined }, { text: "due" }));
    const deltas: string[] = [];

    const text = await createGeminiProvider("key", "gemini-3.8-flash").generate({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      onDelta: (d) => deltas.push(d),
    });

    expect(text).toBe("Uno due");
    expect(deltas).toEqual(["Uno ", "due"]);
    expect(constructed[0]).toEqual({ apiKey: "key" });
  });

  it("caps the output with headroom, thinks at LOW and maps assistant turns to 'model'", async () => {
    mockGenerate.mockResolvedValue({ text: "ok" });
    const controller = new AbortController();

    await createGeminiProvider("key", "gemini-3.5-flash-lite").generate({
      system: "sys",
      messages: [
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
      ],
      maxTokens: 500,
      signal: controller.signal,
      json: true,
    });

    const [params] = mockGenerate.mock.calls[0] as [Record<string, never>];
    expect(params.model).toBe("gemini-3.5-flash-lite");
    expect(params.contents).toEqual([
      { role: "user", parts: [{ text: "a" }] },
      { role: "model", parts: [{ text: "b" }] },
    ]);
    expect(params.config).toMatchObject({
      systemInstruction: "sys",
      maxOutputTokens: 500 + 4096,
      thinkingConfig: { thinkingLevel: "LOW" },
      abortSignal: controller.signal,
      responseMimeType: "application/json",
    });
  });

  it("does not pass off an answer cut at the length limit as a whole one", async () => {
    mockGenerate.mockResolvedValue({ text: "A meta", candidates: [{ finishReason: "MAX_TOKENS" }] });
    await expect(createGeminiProvider("k", "m").generate({ system: "", messages: [] })).rejects.toMatchObject({
      code: "BAD_RESPONSE",
      message: expect.stringContaining("interrotta"),
    });

    mockGenerateStream.mockResolvedValue(
      iterate({ text: "A meta" }, { text: undefined, candidates: [{ finishReason: "MAX_TOKENS" }] }),
    );
    await expect(
      createGeminiProvider("k", "m").generate({ system: "", messages: [], onDelta: () => {} }),
    ).rejects.toMatchObject({ code: "BAD_RESPONSE" });
  });

  it("throws REFUSED when the prompt is blocked or the answer stops for safety", async () => {
    mockGenerate.mockResolvedValue({ text: undefined, promptFeedback: { blockReason: "SAFETY" } });
    await expect(
      createGeminiProvider("k", "m").generate({ system: "", messages: [] }),
    ).rejects.toMatchObject({ code: "REFUSED" });

    mockGenerateStream.mockResolvedValue(
      iterate({ text: "Inizio" }, { candidates: [{ finishReason: "PROHIBITED_CONTENT" }] }),
    );
    await expect(
      createGeminiProvider("k", "m").generate({ system: "", messages: [], onDelta: () => {} }),
    ).rejects.toMatchObject({ code: "REFUSED" });
  });

  it("does not treat a normal stop as a refusal", async () => {
    mockGenerateStream.mockResolvedValue(iterate({ text: "fine", candidates: [{ finishReason: "STOP" }] }));
    await expect(
      createGeminiProvider("k", "m").generate({ system: "", messages: [], onDelta: () => {} }),
    ).resolves.toBe("fine");
  });

  it("classifies API errors by status, not by the URL in the message", async () => {
    mockGenerate.mockRejectedValue(
      Object.assign(new Error("got status: 503 for models/x:generateContent"), { status: 503 }),
    );
    await expect(
      createGeminiProvider("k", "m").generate({ system: "", messages: [] }),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });

    mockGenerate.mockRejectedValue(Object.assign(new Error("quota"), { status: 429 }));
    await expect(
      createGeminiProvider("k", "m").generate({ system: "", messages: [] }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("lists text models without the models/ prefix", async () => {
    mockList.mockResolvedValue(
      iterate(
        { name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", supportedActions: ["generateContent"] },
        { name: "models/embedding-2", displayName: "Embedding", supportedActions: ["embedContent"] },
        { name: "models/gemini-helium", supportedActions: ["generateContent", "countTokens"] },
      ),
    );

    expect(await createGeminiProvider("k", "m").listModels()).toEqual([
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
      { id: "gemini-helium", label: "gemini-helium" },
    ]);
    expect(mockList).toHaveBeenCalledWith({ config: { pageSize: 100 } });
  });

  it("checks the key by listing models", async () => {
    mockList.mockResolvedValue(iterate());
    expect(await createGeminiProvider("k", "m").check()).toEqual({ ok: true });
    expect(mockGenerate).not.toHaveBeenCalled();

    mockList.mockRejectedValue(Object.assign(new Error("API key not valid. Please pass a valid API key."), { status: 400 }));
    const result = await createGeminiProvider("k", "m").check();
    expect(result.ok === false && result.error.code).toBe("AUTH_ERROR");
  });
});
