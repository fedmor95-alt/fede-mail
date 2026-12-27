import { describe, it, expect } from "vitest";
import {
  LOCAL_SERVER_PRESETS,
  aiAccountKindLabel,
  getAiAccountKind,
  listAiAccountKinds,
  registerAiAccountKind,
} from "./accountKinds";

describe("account kinds", () => {
  it("offers every kind, ChatGPT last", () => {
    expect(listAiAccountKinds().map((k) => k.kind)).toEqual([
      "claude",
      "claude_code",
      "openai",
      "gemini",
      "ollama",
      "openai_compatible",
      "chatgpt",
    ]);
  });

  it("adds a ChatGPT account by sign-in, and keeps it out of automatic jobs until the user says so", () => {
    const chatgpt = getAiAccountKind("chatgpt")!;

    // Nothing to type: its own component runs the sign-in.
    expect(chatgpt.fields).toEqual([]);
    expect(chatgpt.component).toBeTypeOf("function");
    expect(chatgpt.rowExtra).toBeTypeOf("function");
    expect(chatgpt.beforeDelete).toBeTypeOf("function");
    expect(chatgpt.freeTextModel).toBe(false);
    expect(chatgpt.joinsBackgroundLine).toBe(false);
    expect(chatgpt.backgroundConsent).toBe("Userà il tuo piano ChatGPT anche per i lavori automatici.");
    expect(chatgpt.deleteMessage?.("ChatGPT (fede@example.com)")).toBe(
      "«ChatGPT (fede@example.com)» viene disconnesso da ChatGPT ed eliminato, e tolto dalla linea di fallback e dai lavori automatici.",
    );
    // The other kinds ask for no consent and join the automatic line by themselves.
    for (const kind of ["claude", "openai", "gemini", "ollama", "openai_compatible"] as const) {
      expect(getAiAccountKind(kind)?.backgroundConsent).toBeUndefined();
      expect(getAiAccountKind(kind)?.joinsBackgroundLine).toBe(true);
    }
  });

  it("adds a Claude plan without a key, and keeps it out of automatic jobs until the user says so", () => {
    const plan = getAiAccountKind("claude_code")!;

    expect(plan.fields).toEqual([]);
    expect(plan.joinsBackgroundLine).toBe(false);
    expect(plan.backgroundConsent).toBe("Userà il tuo abbonamento Claude anche per i lavori automatici.");
    expect(plan.deleteMessage?.("Claude")).toContain("L'accesso di Claude Code resta com'è.");
  });

  // An account can outlive the code that registers its kind.
  it("names a kind nobody registered in words, never by its internal id", () => {
    expect(aiAccountKindLabel("chatgpt")).toBe("ChatGPT");
    expect(aiAccountKindLabel("future_kind" as never)).toBe("Account AI");
  });

  it("asks cloud kinds for a key and local kinds for an address", () => {
    for (const kind of ["claude", "openai", "gemini"] as const) {
      const def = getAiAccountKind(kind)!;
      expect(def.fields).toEqual([expect.objectContaining({ key: "secret", required: true })]);
      expect(def.freeTextModel).toBe(false);
    }
    const ollama = getAiAccountKind("ollama")!;
    expect(ollama.fields.map((f) => f.key)).toEqual(["baseUrl"]);
    expect(ollama.defaults.baseUrl).toBe("http://localhost:11434");
    expect(ollama.freeTextModel).toBe(true);

    const local = getAiAccountKind("openai_compatible")!;
    expect(local.fields.find((f) => f.key === "secret")?.required).toBe(false);
    expect(local.fields.find((f) => f.key === "baseUrl")?.presets).toBe(LOCAL_SERVER_PRESETS);
  });

  it("proposes the usual addresses of local servers", () => {
    expect(LOCAL_SERVER_PRESETS).toEqual([
      { label: "Ollama", value: "http://localhost:11434" },
      { label: "LM Studio", value: "http://localhost:1234" },
      { label: "llama.cpp", value: "http://127.0.0.1:8080" },
    ]);
  });

  it("lets a kind be registered again with its own form", () => {
    const Form = () => null;
    registerAiAccountKind({
      kind: "chatgpt",
      label: "ChatGPT",
      description: "Con il tuo abbonamento.",
      fields: [],
      defaults: { label: "ChatGPT" },
      freeTextModel: false,
      joinsBackgroundLine: false,
      component: Form,
    });
    expect(getAiAccountKind("chatgpt")?.component).toBe(Form);
    expect(aiAccountKindLabel("chatgpt")).toBe("ChatGPT");
    expect(listAiAccountKinds().at(-1)?.kind).toBe("chatgpt");
  });
});
