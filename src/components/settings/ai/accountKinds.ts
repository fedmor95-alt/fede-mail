import type { ComponentType } from "react";
import type { AiAccountInfo, AiAccountKind, AiTier } from "@/services/ai/types";

/** One input of the standard account form. */
export interface AiAccountField {
  key: "baseUrl" | "secret";
  label: string;
  placeholder?: string;
  /** One short sentence under the input. */
  help?: string;
  required: boolean;
  /** Addresses offered as one-click choices (local servers and their usual ports). */
  presets?: { label: string; value: string }[];
}

/** What a kind's own form receives when it replaces the standard one. */
export interface AiAccountFormProps {
  /** The account being edited (without its secret), or null when adding one. */
  account: AiAccountInfo | null;
  /**
   * Call with the saved account (what `createAiAccount` returned, or the one
   * that was edited); the list then reloads and a new account joins the lines.
   */
  onSaved: (account: { id: string; kind: AiAccountKind }) => void;
  onCancel: () => void;
}

export interface AiAccountKindDef {
  kind: AiAccountKind;
  label: string;
  /** One sentence shown in the "add account" picker. */
  description: string;
  /** Inputs of the standard form (besides the name). Ignored when `component` is set. */
  fields: AiAccountField[];
  defaults: { label: string; baseUrl?: string };
  /** The model is typed by hand, with the server's own list as suggestions. */
  freeTextModel: boolean;
  /**
   * Whether a new account also joins the line for automatic jobs. False for
   * accounts on a personal plan, which join it only when the user adds them.
   */
  joinsBackgroundLine: boolean;
  /**
   * The model a new account starts with on a line, for a kind that knows
   * better than the rule used otherwise (the kind's default model, or the
   * first one the account itself lists when there is no default). Return ""
   * to leave the choice to the user.
   */
  startingModel?: (account: AiAccountInfo, tier: AiTier) => string | Promise<string>;
  /** A kind's own way to add or edit an account (for example a sign-in flow). */
  component?: ComponentType<AiAccountFormProps>;
}

const kinds = new Map<AiAccountKind, AiAccountKindDef>();

/** Adds a kind to the "add account" picker, or replaces its definition. */
export function registerAiAccountKind(def: AiAccountKindDef): void {
  kinds.set(def.kind, def);
}

export function getAiAccountKind(kind: AiAccountKind): AiAccountKindDef | null {
  return kinds.get(kind) ?? null;
}

/** In the order they were registered. */
export function listAiAccountKinds(): AiAccountKindDef[] {
  return [...kinds.values()];
}

/** How a kind is called when nothing registered it (an account left from a version that had it). */
const KIND_NAMES: Record<AiAccountKind, string> = {
  claude: "Claude (Anthropic)",
  openai: "OpenAI",
  gemini: "Google Gemini",
  ollama: "Ollama",
  openai_compatible: "Server locale",
  chatgpt: "ChatGPT",
};

/** The name to show for a kind, also when nothing registered it. */
export function aiAccountKindLabel(kind: AiAccountKind): string {
  return kinds.get(kind)?.label ?? KIND_NAMES[kind] ?? "Account AI";
}

export const LOCAL_SERVER_PRESETS = [
  { label: "Ollama", value: "http://localhost:11434" },
  { label: "LM Studio", value: "http://localhost:1234" },
  { label: "llama.cpp", value: "http://127.0.0.1:8080" },
];

const apiKeyField = (placeholder: string, help: string): AiAccountField => ({
  key: "secret",
  label: "Chiave API",
  placeholder,
  help,
  required: true,
});

registerAiAccountKind({
  kind: "claude",
  label: "Claude (Anthropic)",
  description: "Con una chiave API di Anthropic. Si paga a consumo.",
  fields: [apiKeyField("sk-ant-...", "La trovi su console.anthropic.com, alla voce API Keys.")],
  defaults: { label: "Claude" },
  freeTextModel: false,
  joinsBackgroundLine: true,
});

registerAiAccountKind({
  kind: "openai",
  label: "OpenAI",
  description: "Con una chiave API di OpenAI. Si paga a consumo.",
  fields: [apiKeyField("sk-...", "La trovi su platform.openai.com, alla voce API keys.")],
  defaults: { label: "OpenAI" },
  freeTextModel: false,
  joinsBackgroundLine: true,
});

registerAiAccountKind({
  kind: "gemini",
  label: "Google Gemini",
  description: "Con una chiave API di Google AI Studio.",
  fields: [apiKeyField("AIza...", "La trovi su aistudio.google.com, alla voce Get API key.")],
  defaults: { label: "Gemini" },
  freeTextModel: false,
  joinsBackgroundLine: true,
});

registerAiAccountKind({
  kind: "ollama",
  label: "Ollama",
  description: "Modelli che girano sul tuo computer con Ollama. Nessun costo, niente esce dal computer.",
  fields: [
    {
      key: "baseUrl",
      label: "Indirizzo",
      placeholder: "http://localhost:11434",
      help: "Dove risponde Ollama. Di solito va bene così.",
      required: true,
    },
  ],
  defaults: { label: "Ollama", baseUrl: "http://localhost:11434" },
  freeTextModel: true,
  joinsBackgroundLine: true,
});

registerAiAccountKind({
  kind: "openai_compatible",
  label: "Server locale (LM Studio, llama.cpp, altri)",
  description: "Un server sul tuo computer o in rete che parla come OpenAI.",
  fields: [
    {
      key: "baseUrl",
      label: "Indirizzo",
      placeholder: "http://localhost:1234",
      help: "Scegli il programma che usi; se serve, cambia la porta.",
      required: true,
      presets: LOCAL_SERVER_PRESETS,
    },
    {
      key: "secret",
      label: "Chiave",
      placeholder: "Solo se il server la chiede",
      required: false,
    },
  ],
  defaults: { label: "Server locale", baseUrl: "http://localhost:1234" },
  freeTextModel: true,
  joinsBackgroundLine: true,
});
