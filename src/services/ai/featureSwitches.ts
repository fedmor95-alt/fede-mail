/**
 * The switches of the AI features. The router asks them before every request,
 * so nothing here may import the router (see `features.ts` for what needs both).
 */
import { getSetting, setSetting } from "@/services/db/settings";
import type { AiTier } from "./types";

export type AiFeatureGroup = "lettura" | "scrittura" | "posta in arrivo" | "ricerca";

export type AiFeatureId =
  | "thread_summary"
  | "smart_replies"
  | "auto_draft"
  | "writing_style"
  | "auto_categorize"
  | "smart_labels"
  | "translation"
  | "list_summaries"
  | "priority_inbox"
  | "assistant_panel"
  | "inline_writing"
  | "nl_search";

export interface AiFeature {
  id: AiFeatureId;
  /** The setting that holds the switch ("false" is off; anything else, or nothing, follows `defaultOn`). */
  settingKey: string;
  label: string;
  /** What is sent to the model, and when (and what stays possible with the switch off). */
  description: string;
  defaultOn: boolean;
  /** Which fallback line serves it: what the user asks for, or automatic jobs. */
  tier: AiTier;
  group: AiFeatureGroup;
}

/** The switch above all the others. */
export const AI_MASTER_SETTING = "ai_enabled";

/** The order the groups are shown in. */
export const AI_FEATURE_GROUPS: { id: AiFeatureGroup; label: string }[] = [
  { id: "lettura", label: "Lettura" },
  { id: "scrittura", label: "Scrittura" },
  { id: "posta in arrivo", label: "Posta in arrivo" },
  { id: "ricerca", label: "Ricerca" },
];

/** Every AI feature of the app has one entry here, and one switch in the settings. */
export const AI_FEATURES: readonly AiFeature[] = [
  {
    id: "thread_summary",
    settingKey: "ai_auto_summarize",
    label: "Riassunto in cima alle conversazioni lunghe",
    description:
      "Quando apri una conversazione lunga, il suo testo viene mandato al modello, con il tuo nome e indirizzo, per scriverne il riassunto. Da spento resta il pulsante «Riassumi»: il riassunto si fa solo quando lo premi.",
    defaultOn: true,
    tier: "interactive",
    group: "lettura",
  },
  {
    id: "translation",
    settingKey: "ai_translation",
    label: "Traduzione dei messaggi",
    description:
      "Quando chiedi di tradurre un messaggio, o ne apri uno in una lingua che hai scelto di tradurre sempre, il suo oggetto e il suo testo vengono mandati al modello.",
    defaultOn: true,
    tier: "interactive",
    group: "lettura",
  },
  {
    id: "assistant_panel",
    settingKey: "ai_assistant_panel",
    label: "Assistente",
    description:
      "Quando fai una domanda nel pannello dell'assistente, vengono mandati al modello la domanda, la conversazione aperta, il tuo nome e i tuoi indirizzi e, quando la risposta va cercata nella posta, il testo delle email trovate.",
    defaultOn: true,
    tier: "interactive",
    group: "lettura",
  },
  {
    id: "smart_replies",
    settingKey: "ai_smart_replies",
    label: "Risposte rapide",
    description:
      "Quando apri una conversazione, il suo testo viene mandato al modello per proporti fino a tre risposte brevi.",
    defaultOn: true,
    tier: "interactive",
    group: "scrittura",
  },
  {
    id: "inline_writing",
    settingKey: "ai_inline_writing",
    label: "Scrivi con l'AI",
    description:
      "Quando lo chiedi mentre scrivi, vengono mandati al modello le tue istruzioni, il testo che stai scrivendo, oggetto e destinatari, il tuo nome e indirizzo e, se stai rispondendo, la conversazione.",
    defaultOn: true,
    tier: "interactive",
    group: "scrittura",
  },
  {
    id: "auto_draft",
    settingKey: "ai_auto_draft_enabled",
    label: "Bozza di risposta già pronta",
    description:
      "Quando clicchi Rispondi sotto una conversazione, la conversazione viene mandata al modello per preparare una bozza che puoi modificare.",
    defaultOn: true,
    tier: "background",
    group: "scrittura",
  },
  {
    id: "writing_style",
    settingKey: "ai_writing_style_enabled",
    label: "Bozze nel tuo stile",
    description:
      "Una volta per casella, alcune email che hai inviato vengono mandate al modello per descrivere come scrivi; la descrizione serve alle bozze.",
    defaultOn: true,
    tier: "background",
    group: "scrittura",
  },
  {
    id: "list_summaries",
    settingKey: "ai_list_summaries",
    label: "Riassunti nell'elenco",
    description:
      "Per le conversazioni arrivate da poco, il testo viene mandato al modello per scrivere una riga di riassunto nell'elenco.",
    defaultOn: true,
    tier: "background",
    group: "posta in arrivo",
  },
  {
    id: "priority_inbox",
    settingKey: "ai_priority_inbox",
    label: "Prioritarie in cima alla posta in arrivo",
    description:
      "Per le email arrivate da poco, mittente, oggetto e testo vengono mandati al modello per capire quali aspettano una tua risposta.",
    defaultOn: true,
    tier: "background",
    group: "posta in arrivo",
  },
  {
    id: "auto_categorize",
    settingKey: "ai_auto_categorize",
    label: "Categorie automatiche",
    description:
      "A ogni sincronizzazione, mittente, oggetto e anteprima delle email nuove vengono mandati al modello per scegliere la categoria.",
    defaultOn: true,
    tier: "background",
    group: "posta in arrivo",
  },
  {
    id: "smart_labels",
    settingKey: "ai_smart_labels",
    label: "Etichette smart",
    description:
      "A ogni sincronizzazione, mittente, oggetto e anteprima delle email nuove vengono mandati al modello per applicare le etichette smart che hai descritto.",
    defaultOn: true,
    tier: "background",
    group: "posta in arrivo",
  },
  {
    id: "nl_search",
    settingKey: "ai_nl_search",
    label: "Cerca a parole tue",
    description:
      "Quando cerchi scrivendo una frase, o fai una domanda sulla tua posta, la frase viene mandata al modello, con i tuoi indirizzi e i nomi delle tue etichette, per trasformarla in una ricerca.",
    defaultOn: true,
    tier: "interactive",
    group: "ricerca",
  },
];

export function getAiFeature(id: AiFeatureId): AiFeature {
  const feature = AI_FEATURES.find((f) => f.id === id);
  if (!feature) throw new Error(`Unknown AI feature: ${id}`);
  return feature;
}

export function isAiFeatureId(value: string): value is AiFeatureId {
  return AI_FEATURES.some((f) => f.id === value);
}

function isOn(value: string | null, defaultOn: boolean): boolean {
  if (value === null) return defaultOn;
  return value !== "false";
}

export async function isAiMasterEnabled(): Promise<boolean> {
  return isOn(await getSetting(AI_MASTER_SETTING), true);
}

/** Whether the feature's switch is on. Always false when the master switch is off. */
export async function isAiFeatureEnabled(id: AiFeatureId): Promise<boolean> {
  const feature = getAiFeature(id);
  if (!(await isAiMasterEnabled())) return false;
  return isOn(await getSetting(feature.settingKey), feature.defaultOn);
}

export const AI_OFF_SENTENCE = "Le funzioni AI sono spente. Puoi riaccenderle nelle impostazioni.";

export function featureOffSentence(id: AiFeatureId): string {
  return `La funzione «${getAiFeature(id).label}» è spenta nelle impostazioni.`;
}

/**
 * Why work that depends on these switches may not be done, as a sentence for
 * the user, or null when it may: the master switch is on and so is at least
 * one of `ids` (an empty list depends on the master switch only).
 */
export async function switchedOffReason(ids: readonly AiFeatureId[]): Promise<string | null> {
  if (!(await isAiMasterEnabled())) return AI_OFF_SENTENCE;
  const [first] = ids;
  if (!first) return null;
  for (const id of ids) {
    const feature = getAiFeature(id);
    if (isOn(await getSetting(feature.settingKey), feature.defaultOn)) return null;
  }
  return featureOffSentence(first);
}

/** The state of every switch, for the settings page. */
export async function getAiFeatureStates(): Promise<{ master: boolean; features: Record<AiFeatureId, boolean> }> {
  const features = {} as Record<AiFeatureId, boolean>;
  for (const feature of AI_FEATURES) {
    features[feature.id] = isOn(await getSetting(feature.settingKey), feature.defaultOn);
  }
  return { master: await isAiMasterEnabled(), features };
}

const listeners = new Set<() => void>();

/** Called when a switch is flipped, so open views can show or hide their AI parts. */
export function onAiFeaturesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function announce(): void {
  for (const listener of [...listeners]) listener();
}

export async function setAiFeatureEnabled(id: AiFeatureId, enabled: boolean): Promise<void> {
  await setSetting(getAiFeature(id).settingKey, enabled ? "true" : "false");
  announce();
}

export async function setAiMasterEnabled(enabled: boolean): Promise<void> {
  await setSetting(AI_MASTER_SETTING, enabled ? "true" : "false");
  announce();
}
