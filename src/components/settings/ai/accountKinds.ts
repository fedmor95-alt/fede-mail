import type { ComponentType } from "react";
import type { AiAccountInfo, AiAccountKind, AiTier } from "@/services/ai/types";
import { openChatGptUsage } from "@/components/ui/ChatGptPlanNotice";
import { ClaudeCodeConnect, ClaudeCodeRow } from "./ClaudeCodeConnect";
import { ChatGptAccountRow, ChatGptConnect, disconnectBeforeDelete } from "./ChatGptConnect";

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

/** What a kind's own line under an account of the list receives. */
export interface AiAccountRowProps {
  account: AiAccountInfo;
  /** Whether the last check said that the account does not work. */
  failed?: boolean;
  /** Opens the kind's form for this account. */
  onEdit: () => void;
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
  /** Shown under each account of the kind in the list (for example how it is paid for, and a way to disconnect). */
  rowExtra?: ComponentType<AiAccountRowProps>;
  /** What an account of the kind lacks when it has no credentials, instead of "Manca la chiave.". */
  notReadyMessage?: string;
  /**
   * Runs before an account of the kind is deleted (for example to end its
   * session at the provider). The deletion goes on whatever it does; a
   * sentence it returns is shown to the user afterwards.
   */
  beforeDelete?: (account: AiAccountInfo) => Promise<string | null>;
  /** The question asked before deleting an account of the kind, instead of the one about its key. */
  deleteMessage?: (label: string) => string;
  /**
   * One sentence the user has to accept before an account of the kind is put
   * on the line for automatic jobs; it then stays under that step.
   */
  backgroundConsent?: string;
  /**
   * Shown under every step of the kind on a line, next to where its model is
   * chosen: how the step is paid for, and a link to where that is managed.
   */
  stepNote?: { text: string; link?: { label: string; open: () => void } };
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
  claude_code: "Claude (abbonamento)",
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
  kind: "claude_code",
  label: "Claude (abbonamento)",
  description:
    "Con il tuo abbonamento Claude, senza chiave API. Serve Claude Code installato su questo computer; accedi dal browser.",
  fields: [],
  defaults: { label: "Claude (abbonamento)" },
  freeTextModel: false,
  // A personal plan works for automatic jobs only when the user says so, step by step.
  joinsBackgroundLine: false,
  component: ClaudeCodeConnect,
  rowExtra: ClaudeCodeRow,
  deleteMessage: (label) =>
    `«${label}» viene eliminato e tolto dalla linea di fallback e dai lavori automatici. L'accesso di Claude Code resta com'è.`,
  backgroundConsent: "Userà il tuo abbonamento Claude anche per i lavori automatici.",
  stepNote: { text: "Usa l'abbonamento Claude" },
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
  description: "Modelli che girano sul tuo computer con Ollama. Nessun costo, e la posta non esce dal computer.",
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

registerAiAccountKind({
  kind: "chatgpt",
  label: "ChatGPT",
  description: "Con il tuo piano ChatGPT (Plus o Pro): accedi dal browser, senza chiave API.",
  fields: [],
  defaults: { label: "ChatGPT" },
  freeTextModel: false,
  // A personal plan works for automatic jobs only when the user says so, step by step.
  joinsBackgroundLine: false,
  component: ChatGptConnect,
  rowExtra: ChatGptAccountRow,
  notReadyMessage: "Accesso a ChatGPT non attivo: accedi di nuovo.",
  beforeDelete: disconnectBeforeDelete,
  deleteMessage: (label) =>
    `«${label}» viene disconnesso da ChatGPT ed eliminato, e tolto dalla linea di fallback e dai lavori automatici.`,
  backgroundConsent: "Userà il tuo piano ChatGPT anche per i lavori automatici.",
  stepNote: { text: "Usa il piano ChatGPT", link: { label: "Gestisci utilizzo", open: openChatGptUsage } },
});
