import { deleteSetting, getSetting, getSecureSetting, setSetting } from "@/services/db/settings";
import { createAiAccount, legacyAiAccountId } from "@/services/db/aiAccounts";
import { isEncrypted } from "@/utils/crypto";
import { getAiFeature, type AiFeatureId } from "./featureSwitches";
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

/**
 * The old Ollama provider always called `<address>/v1`. The new one adds
 * `/v1` only to a bare server address, so an address saved with a path (a
 * server behind a proxy) gets it here and keeps pointing where it did.
 */
export function legacyLocalAddress(saved: string): string {
  const trimmed = saved.trim().replace(/\/+$/, "");
  const path = trimmed.replace(/^(?:https?:\/\/)?[^/]+/i, "");
  return path !== "" && !/\/v1$/i.test(path) ? `${trimmed}/v1` : trimmed;
}

/** The new jobs that read incoming mail by themselves, as the old automatic categories did. */
const READS_INCOMING_MAIL: AiFeatureId[] = ["list_summaries", "priority_inbox"];

/**
 * Who had turned the automatic categories off had said no to the only job
 * that sent incoming mail to a model by itself: the new ones start off too.
 */
async function keepAutomaticReadingOff(): Promise<void> {
  if ((await getSetting("ai_auto_categorize")) !== "false") return;
  for (const id of READS_INCOMING_MAIL) {
    const { settingKey } = getAiFeature(id);
    if ((await getSetting(settingKey)) === null) await setSetting(settingKey, "false");
  }
}

/**
 * Turns the old single-provider settings into AI accounts and the two
 * fallback lines. Runs once, after the database migrations. Never throws: a
 * failure here must not stop the app from starting, and it is retried at the
 * next start.
 *
 * Every provider that still has a key becomes an account, but only the one
 * that was selected goes on the lines: mail must not start going to a
 * provider the user had stopped using. The others wait in the account list
 * until the user adds them as steps. The old keys stay where they are (each
 * goes when its account is deleted); the key of the retired GitHub Models
 * provider, which no screen can show any more, is removed.
 */
export async function migrateLegacyAiSettings(): Promise<void> {
  try {
    if ((await getSetting(MIGRATED_FLAG)) === "true") return;

    const saved = await getSetting("ai_provider");
    // "copilot" (GitHub Models) is retired: who had chosen it had not chosen
    // any of the others, whatever keys are still around, so the lines stay
    // empty until they pick one. Claude is what a choice never made meant.
    const active: LegacyKind | null =
      saved === "copilot"
        ? null
        : saved === "openai" || saved === "gemini" || saved === "ollama"
          ? saved
          : "claude";

    const migrated: LegacyKind[] = [];
    let localModel = DEFAULT_MODELS.ollama;
    /** A key is there but could not be read this time. */
    let unread = false;

    for (const kind of LEGACY_ORDER) {
      // Fixed ids make a second run (another window, a crash half way) a no-op.
      const id = legacyAiAccountId(kind);
      if (kind === "ollama") {
        // The address has no seeded default: it is there only if the user saved it.
        const url = (await getSetting("ollama_server_url"))?.trim();
        if (!url) continue;
        localModel = (await getSetting("ollama_model"))?.trim() || DEFAULT_MODELS.ollama;
        await createAiAccount({ id, kind, label: LABELS[kind], baseUrl: legacyLocalAddress(url) });
      } else {
        const key = await getSecureSetting(`${kind}_api_key`);
        // Still in its encrypted form: it could not be decrypted (the key file
        // changed). No provider would accept it as a key.
        if (key && isEncrypted(key)) unread = true;
        if (!key || isEncrypted(key)) continue;
        await createAiAccount({ id, kind, label: LABELS[kind], secret: key });
      }
      migrated.push(kind);
    }

    if (active && migrated.includes(active)) {
      const accountId = legacyAiAccountId(active);
      const local = active === "ollama";
      const main: AiLineStep[] = [
        { accountId, model: local ? localModel : resolveModel(active, await getSetting(`${active}_model`)) },
      ];
      const background: AiLineStep[] = [{ accountId, model: local ? localModel : BACKGROUND_MODELS[active] }];
      if ((await getSetting(LINE_SETTING_KEYS.interactive)) === null) {
        await setSetting(LINE_SETTING_KEYS.interactive, JSON.stringify(main));
      }
      if ((await getSetting(LINE_SETTING_KEYS.background)) === null) {
        await setSetting(LINE_SETTING_KEYS.background, JSON.stringify(background));
      }
    }

    await keepAutomaticReadingOff();
    await deleteSetting("copilot_api_key");
    // The key file may only have been busy: the next start tries again (what
    // was moved now has a fixed id and is left as it is).
    if (!unread) await setSetting(MIGRATED_FLAG, "true");
  } catch (err) {
    console.error("Could not move the old AI settings to AI accounts:", err instanceof Error ? err.name : "error");
  }
}
