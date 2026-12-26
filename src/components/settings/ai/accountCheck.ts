import { aiErrorMessage, aiErrorMessageForCode } from "@/services/ai/errors";
import { readLine } from "@/services/ai/line";
import { getProviderClient } from "@/services/ai/providerManager";
import { accountProblem, hasAiProvider } from "@/services/ai/providers/registry";
import { DEFAULT_MODELS, type AiAccount, type AiProviderClient } from "@/services/ai/types";
import { getAiAccount } from "@/services/db/aiAccounts";
import { getAiAccountKind } from "./accountKinds";

export type AiAccountCheck =
  /** `warning`: the account works, but something it is asked for on a line does not. */
  { ok: true; warning?: string } | { ok: false; message: string };

const CHECK_TIMEOUT_MS = 15_000;

/** What is missing before the account can even be tried, in the user's words. */
export function accountSetupProblem(account: AiAccount): string | null {
  if (!hasAiProvider(account.kind)) return "Questo tipo di account non è disponibile in questa versione.";
  if (!accountProblem(account)) return null;
  // The registry says something required is missing: the address for a server, otherwise the key.
  const needsAddress = account.kind === "openai_compatible" && !account.baseUrl;
  if (needsAddress) return "Manca l'indirizzo del server.";
  return getAiAccountKind(account.kind)?.notReadyMessage ?? "Manca la chiave.";
}

/**
 * A model typed by hand for this account, on either line, that its server
 * does not have. Null when all are there, or when that cannot be told.
 */
async function missingModel(account: AiAccount, client: AiProviderClient): Promise<string | null> {
  // Where the model is picked from the provider's own list there is nothing to mistype.
  if (!getAiAccountKind(account.kind)?.freeTextModel) return null;
  try {
    const steps = [...(await readLine("interactive")), ...(await readLine("background"))];
    const wanted = new Set(steps.filter((s) => s.accountId === account.id && s.model).map((s) => s.model));
    if (wanted.size === 0) return null;
    const listed = (await client.listModels()).map((m) => m.id);
    // A server that lists nothing may still answer (llama.cpp has one model, under any name).
    if (listed.length === 0) return null;
    // Ollama lists "llama3.2:latest" for what it also answers to as "llama3.2".
    return [...wanted].find((model) => !listed.includes(model) && !listed.includes(`${model}:latest`)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Asks the provider whether the account works (it lists the models: no
 * tokens are spent). Always answers, with an Italian reason when it fails.
 * The account is read here, by id, so its key is in memory only for the
 * time of the check and never in the page that asked.
 */
export async function checkAiAccount(accountId: string, timeoutMs = CHECK_TIMEOUT_MS): Promise<AiAccountCheck> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<AiAccountCheck>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, message: aiErrorMessageForCode("TIMEOUT") }), timeoutMs);
  });
  const probe = (async (): Promise<AiAccountCheck> => {
    try {
      const account = await getAiAccount(accountId);
      if (!account) return { ok: false, message: "Questo account non esiste più." };
      const setup = accountSetupProblem(account);
      if (setup) return { ok: false, message: setup };
      const client = await getProviderClient(account, DEFAULT_MODELS[account.kind]);
      const result = await client.check();
      if (!result.ok) return { ok: false, message: aiErrorMessage(result.error) };
      const missing = await missingModel(account, client);
      return missing
        ? { ok: true, warning: `Risponde, ma non ha il modello «${missing}» che hai messo nella linea.` }
        : { ok: true };
    } catch (err) {
      return { ok: false, message: aiErrorMessage(err) };
    }
  })();

  try {
    return await Promise.race([probe, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
