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

import { addAccountToLines, defaultModelFor, freeModelFor, nextStep, startingModelFor } from "./lineDefaults";
import { registerAiAccountKind, type AiAccountKindDef } from "./accountKinds";
import { createMockAiAccountInfo as aiAccount } from "@/test/mocks";

const claude = aiAccount();
const gemini = aiAccount({ id: "g1", kind: "gemini", label: "Gemini" });
const ollama = aiAccount({ id: "o1", kind: "ollama", label: "Ollama", hasSecret: false, baseUrl: "http://localhost:11434" });
const local = aiAccount({ id: "l1", kind: "openai_compatible", label: "LM Studio", hasSecret: false, baseUrl: "http://localhost:1234" });
const chatgpt = aiAccount({ id: "c1", kind: "chatgpt", label: "ChatGPT" });

/** A kind as the ChatGPT unit registers it: its own models, none of them curated here, picked from a list. */
function chatgptKind(overrides: Partial<AiAccountKindDef> = {}): AiAccountKindDef {
  return {
    kind: "chatgpt",
    label: "ChatGPT",
    description: "",
    fields: [],
    defaults: { label: "ChatGPT" },
    freeTextModel: false,
    joinsBackgroundLine: false,
    ...overrides,
  };
}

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

  // A kind with no curated models whose model is picked from a list, not typed:
  // the only place its models are known is the account itself.
  it("starts a kind that has no default model on the first one its account lists", async () => {
    registerAiAccountKind(chatgptKind());
    loadModelOptions.mockResolvedValue(models("gpt-plan-model", "gpt-plan-other"));

    expect(await startingModelFor(chatgpt, "interactive")).toBe("gpt-plan-model");
    expect(loadModelOptions).toHaveBeenCalledWith(chatgpt);

    expect(await addAccountToLines(chatgpt)).toBe(true);
    expect(lines.interactive).toEqual([{ accountId: "c1", model: "gpt-plan-model" }]);

    // Nothing listed (not signed in yet, offline): the user picks, and is told so.
    lines.interactive = [];
    loadModelOptions.mockResolvedValue([]);
    expect(await addAccountToLines(chatgpt)).toBe(false);
    expect(lines.interactive).toEqual([]);
  });

  it("lets a kind say itself which model a new account starts with", async () => {
    const startingModel = vi.fn(async (_account: unknown, tier: string) => (tier === "background" ? "" : "gpt-chosen-by-the-kind"));
    registerAiAccountKind(chatgptKind({ startingModel, joinsBackgroundLine: true }));
    loadModelOptions.mockResolvedValue(models("gpt-plan-model"));

    expect(await addAccountToLines(chatgpt)).toBe(true);

    expect(startingModel).toHaveBeenCalledWith(chatgpt, "interactive");
    expect(lines.interactive).toEqual([{ accountId: "c1", model: "gpt-chosen-by-the-kind" }]);
    // "" from the kind means "let the user choose": that line is left alone.
    expect(lines.background).toEqual([]);
    expect(loadModelOptions).not.toHaveBeenCalled();
  });

  it("never puts an account on a personal plan among the automatic jobs by itself", async () => {
    registerAiAccountKind(chatgptKind({ freeTextModel: true }));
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

  it("finds a model of an account that no other step uses", () => {
    const steps = [
      { accountId: "a1", model: "claude-haiku-5-5" },
      { accountId: "g1", model: "gemini-3.8-flash" },
    ];

    // The default is taken by step 1: the next curated one.
    expect(freeModelFor(claude, steps, "interactive")).toBe("claude-sonnet-5-6");
    // Step 1 itself is the one being changed: its own model does not count.
    expect(freeModelFor(claude, steps, "interactive", 0)).toBe("claude-haiku-5-5");
    // Every curated model taken: no model, the user picks one.
    const full = ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6"].map((model) => ({ accountId: "a1", model }));
    expect(freeModelFor(claude, full, "interactive")).toBe("");
    expect(freeModelFor(claude, [...full, { accountId: "a1", model: "" }], "interactive")).toBeNull();
  });

  it("proposes the next model the server is known to have, not an empty one", () => {
    const listed = models("qwen3:8b", "llama3.2:3b", "mistral");
    const used = [{ accountId: "l1", model: "qwen3:8b" }];

    expect(freeModelFor(local, used, "interactive", undefined, listed)).toBe("llama3.2:3b");
    expect(nextStep([local], used, "interactive", () => listed)).toEqual({ accountId: "l1", model: "llama3.2:3b" });
    // The step being changed does not count as taken.
    expect(freeModelFor(local, used, "interactive", 0, listed)).toBe("qwen3:8b");
    // Everything the server has is on the line: nothing to propose, not even an empty step.
    const all = listed.map((m) => ({ accountId: "l1", model: m.id }));
    expect(freeModelFor(local, all, "interactive", undefined, listed)).toBeNull();
    expect(nextStep([local], all, "interactive", () => listed)).toBeNull();
  });

  it("does not propose a guessed default the server is known not to have", () => {
    // Ollama's default is llama3.2: this server has other models.
    const listed = models("qwen3:8b", "gemma3");
    expect(freeModelFor(ollama, [], "interactive", undefined, listed)).toBe("qwen3:8b");
    expect(freeModelFor(ollama, [], "interactive", undefined, models("gemma3", "llama3.2"))).toBe("llama3.2");
  });

  it("keeps the empty model only while no list is known", () => {
    const used = [{ accountId: "l1", model: "qwen3:8b" }];
    expect(freeModelFor(local, used, "interactive")).toBe("");
    expect(freeModelFor(local, used, "interactive", undefined, null)).toBe("");
    expect(freeModelFor(local, used, "interactive", undefined, [])).toBe("");
    expect(nextStep([local], used, "interactive", () => null)).toEqual({ accountId: "l1", model: "" });
  });

  it("offers a cloud account's curated models first, then what only the provider lists", () => {
    const listed = models("claude-haiku-5-5", "claude-new-7");
    const curated = ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6"].map((model) => ({ accountId: "a1", model }));

    expect(freeModelFor(claude, curated.slice(0, 1), "interactive", undefined, listed)).toBe("claude-sonnet-5-6");
    expect(freeModelFor(claude, curated, "interactive", undefined, listed)).toBe("claude-new-7");
    expect(freeModelFor(claude, [...curated, { accountId: "a1", model: "claude-new-7" }], "interactive", undefined, listed)).toBeNull();
  });

  it("proposes an empty model for a local account whose default is taken, and nothing when all is used", () => {

    const used = [{ accountId: "o1", model: "llama3.2" }];
    expect(nextStep([ollama], used, "interactive")).toEqual({ accountId: "o1", model: "" });
    expect(nextStep([ollama], [...used, { accountId: "o1", model: "" }], "interactive")).toBeNull();
    expect(nextStep([], [], "interactive")).toBeNull();
  });
});
