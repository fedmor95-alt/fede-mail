import { describe, it, expect } from "vitest";
import {
  LOCAL_SERVER_PRESETS,
  aiAccountKindLabel,
  getAiAccountKind,
  listAiAccountKinds,
  registerAiAccountKind,
} from "./accountKinds";

describe("account kinds", () => {
  it("offers the kinds this unit serves, and leaves ChatGPT to the unit that builds it", () => {
    expect(listAiAccountKinds().map((k) => k.kind)).toEqual(["claude", "openai", "gemini", "ollama", "openai_compatible"]);
    expect(getAiAccountKind("chatgpt")).toBeNull();
  });

  // An account can outlive the code that registers its kind (a build without that unit).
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

  it("lets another unit add a kind with its own form", () => {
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
