import { getSetting, getSecureSetting, setSetting } from "@/services/db/settings";
import { createAiAccount } from "@/services/db/aiAccounts";
import { LINE_SETTING_KEYS, type AiLineStep } from "./line";
import { BACKGROUND_MODELS, DEFAULT_MODELS, resolveModel } from "./types";

const MIGRATED_FLAG = "ai_accounts_migrated";

type LegacyKind = "claude" | "openai" | "gemini" | "ollama";

const LEGACY_ORDER: LegacyKind[] = ["claude", "openai", "gemini", "ollama"];

const LABELS: Record<LegacyKind, string> = {
  claude: "Claude",
  openai: "OpenAI",
  gemini: "Gemini",
  ollama: "Ollama",
};

/** Fixed ids make a second run (another window, a crash half way) a no-op. */
function legacyAccountId(kind: LegacyKind): string {
  return `legacy-${kind}`;
}

/**
 * Turns the old single-provider settings into AI accounts and the two
 * fallback lines. Runs once, after the database migrations; the old keys are
 * left where they are. Never throws: a failure here must not stop the app
 * from starting, and it is retried at the next start.
 */
export async function migrateLegacyAiSettings(): Promise<void> {
  try {
    if ((await getSetting(MIGRATED_FLAG)) === "true") return;

    const saved = await getSetting("ai_provider");
    // "copilot" (GitHub Models) is retired: it is treated as if nothing were chosen.
    const active: LegacyKind =
      saved === "openai" || saved === "gemini" || saved === "ollama" ? saved : "claude";

    const migrated: LegacyKind[] = [];
    let localModel = DEFAULT_MODELS.ollama;

    for (const kind of LEGACY_ORDER) {
      if (kind === "ollama") {
        // The address has no seeded default: it is there only if the user saved it.
        const url = (await getSetting("ollama_server_url"))?.trim();
        if (!url) continue;
        localModel = (await getSetting("ollama_model"))?.trim() || DEFAULT_MODELS.ollama;
        await createAiAccount({ id: legacyAccountId(kind), kind, label: LABELS[kind], baseUrl: url });
      } else {
        const key = await getSecureSetting(`${kind}_api_key`);
        if (!key) continue;
        await createAiAccount({ id: legacyAccountId(kind), kind, label: LABELS[kind], secret: key });
      }
      migrated.push(kind);
    }

    if (migrated.length > 0) {
      const ordered = [...migrated.filter((k) => k === active), ...migrated.filter((k) => k !== active)];
      const main: AiLineStep[] = [];
      const background: AiLineStep[] = [];
      for (const kind of ordered) {
        const accountId = legacyAccountId(kind);
        if (kind === "ollama") {
          main.push({ accountId, model: localModel });
          background.push({ accountId, model: localModel });
          continue;
        }
        const model = kind === active ? resolveModel(kind, await getSetting(`${kind}_model`)) : DEFAULT_MODELS[kind];
        main.push({ accountId, model });
        background.push({ accountId, model: BACKGROUND_MODELS[kind] });
      }
      if ((await getSetting(LINE_SETTING_KEYS.interactive)) === null) {
        await setSetting(LINE_SETTING_KEYS.interactive, JSON.stringify(main));
      }
      if ((await getSetting(LINE_SETTING_KEYS.background)) === null) {
        await setSetting(LINE_SETTING_KEYS.background, JSON.stringify(background));
      }
    }

    await setSetting(MIGRATED_FLAG, "true");
  } catch (err) {
    console.error("Could not move the old AI settings to AI accounts:", err instanceof Error ? err.name : "error");
  }
}
