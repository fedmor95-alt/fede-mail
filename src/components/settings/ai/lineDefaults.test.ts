import { describe, it, expect, beforeEach, vi } from "vitest";

const { lines, loadModelOptions } = vi.hoisted(() => ({
  lines: { interactive: [], background: [] } as Record<string, { accountId: string; model: string }[]>,
  loadModelOptions: vi.fn(),
}));

vi.mock("@/services/ai/line", () => ({
  readLine: vi.fn(async (tier: string) => lines[tier] ?? []),
  writeLine: vi.fn(async (tier: string, steps: { accountId: string; model: string }[]) => {
    lines[tier] = steps;
  }),
}));
vi.mock("./modelOptions", () => ({ loadModelOptions }));

import { addAccountToLines, defaultModelFor, nextStep, startingModelFor } from "./lineDefaults";
import { registerAiAccountKind } from "./accountKinds";
import { createMockAiAccount as aiAccount } from "@/test/mocks";

const claude = aiAccount();
const gemini = aiAccount({ id: "g1", kind: "gemini", label: "Gemini" });
const ollama = aiAccount({ id: "o1", kind: "ollama", label: "Ollama", secret: null, baseUrl: "http://localhost:11434" });
const local = aiAccount({ id: "l1", kind: "openai_compatible", label: "LM Studio", secret: null, baseUrl: "http://localhost:1234" });
const chatgpt = aiAccount({ id: "c1", kind: "chatgpt", label: "ChatGPT" });

const models = (...ids: string[]) => ids.map((id) => ({ id, label: id }));

beforeEach(() => {
  vi.clearAllMocks();
  lines.interactive = [];
  lines.background = [];
  loadModelOptions.mockResolvedValue([]);
});

describe("line defaults", () => {
  it("starts cloud accounts on the default model, and on the cheap one for automatic jobs", () => {
    expect(defaultModelFor(gemini, "interactive")).toBe("gemini-3.8-flash");
    expect(defaultModelFor(gemini, "background")).toBe("gemini-3.5-flash-lite");
    expect(defaultModelFor(claude, "background")).toBe("claude-haiku-5-5");
  });

  it("asks a local server what it has before choosing a model", async () => {
    loadModelOptions.mockResolvedValue(models("qwen3:8b", "llama3.2"));
    expect(await startingModelFor(ollama, "interactive")).toBe("llama3.2");

    loadModelOptions.mockResolvedValue(models("qwen3:8b", "mistral"));
    expect(await startingModelFor(ollama, "interactive")).toBe("qwen3:8b");

    loadModelOptions.mockResolvedValue([]);
    expect(await startingModelFor(ollama, "interactive")).toBe("llama3.2");
    expect(await startingModelFor(local, "interactive")).toBe("");

    expect(await startingModelFor(claude, "interactive")).toBe("claude-haiku-5-5");
  });

  it("puts a new account at the end of both lines", async () => {
    lines.interactive = [{ accountId: "a1", model: "claude-haiku-5-5" }];

    expect(await addAccountToLines(gemini)).toBe(true);

    expect(lines.interactive).toEqual([
      { accountId: "a1", model: "claude-haiku-5-5" },
      { accountId: "g1", model: "gemini-3.8-flash" },
    ]);
    expect(lines.background).toEqual([{ accountId: "g1", model: "gemini-3.5-flash-lite" }]);
  });

  it("leaves the lines alone when no model can be chosen, or the account is already there", async () => {
    expect(await addAccountToLines(local)).toBe(false);
    expect(lines.interactive).toEqual([]);

    lines.interactive = [{ accountId: "a1", model: "claude-opus-5-6" }];
    lines.background = [{ accountId: "a1", model: "claude-haiku-5-5" }];
    expect(await addAccountToLines(claude)).toBe(false);
    expect(lines.interactive).toEqual([{ accountId: "a1", model: "claude-opus-5-6" }]);
  });

  it("never puts an account on a personal plan among the automatic jobs by itself", async () => {
    registerAiAccountKind({
      kind: "chatgpt",
      label: "ChatGPT",
      description: "",
      fields: [],
      defaults: { label: "ChatGPT" },
      freeTextModel: true,
      joinsBackgroundLine: false,
    });
    loadModelOptions.mockResolvedValue(models("gpt-plan-model"));

    expect(await addAccountToLines(chatgpt)).toBe(true);

    expect(lines.interactive).toEqual([{ accountId: "c1", model: "gpt-plan-model" }]);
    expect(lines.background).toEqual([]);

    // Offered for automatic jobs only after every other account.
    expect(nextStep([chatgpt, gemini], [], "background")?.accountId).toBe("g1");
    expect(nextStep([chatgpt, gemini], [], "interactive")?.accountId).toBe("c1");
    expect(nextStep([chatgpt], [], "background")?.accountId).toBe("c1");
  });

  it("proposes an account not yet on the line, then another model of one already there", () => {
    const first = nextStep([claude, gemini], [], "interactive");
    expect(first).toEqual({ accountId: "a1", model: "claude-haiku-5-5" });

    const second = nextStep([claude, gemini], [first!], "interactive");
    expect(second).toEqual({ accountId: "g1", model: "gemini-3.8-flash" });

    const third = nextStep([claude, gemini], [first!, second!], "interactive");
    expect(third).toEqual({ accountId: "a1", model: "claude-sonnet-5-6" });
  });

  it("proposes an empty model for a local account whose default is taken, and nothing when all is used", () => {
    const used = [{ accountId: "o1", model: "llama3.2" }];
    expect(nextStep([ollama], used, "interactive")).toEqual({ accountId: "o1", model: "" });
    expect(nextStep([ollama], [...used, { accountId: "o1", model: "" }], "interactive")).toBeNull();
    expect(nextStep([], [], "interactive")).toBeNull();
  });
});
