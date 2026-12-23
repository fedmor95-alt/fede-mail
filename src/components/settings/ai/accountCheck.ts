import { aiErrorMessage, aiErrorMessageForCode } from "@/services/ai/errors";
import { getProviderClient } from "@/services/ai/providerManager";
import { accountProblem, hasAiProvider } from "@/services/ai/providers/registry";
import { DEFAULT_MODELS, type AiAccount } from "@/services/ai/types";

export type AiAccountCheck = { ok: true } | { ok: false; message: string };

const CHECK_TIMEOUT_MS = 15_000;

/** What is missing before the account can even be tried, in the user's words. */
export function accountSetupProblem(account: AiAccount): string | null {
  if (!hasAiProvider(account.kind)) return "Questo tipo di account non è disponibile in questa versione.";
  if (!accountProblem(account)) return null;
  // The registry says something required is missing: the address for a server, otherwise the key.
  const needsAddress = account.kind === "openai_compatible" && !account.baseUrl;
  return needsAddress ? "Manca l'indirizzo del server." : "Manca la chiave.";
}

/**
 * Asks the provider whether the account works (it lists the models: no
 * tokens are spent). Always answers, with an Italian reason when it fails.
 */
export async function checkAiAccount(account: AiAccount, timeoutMs = CHECK_TIMEOUT_MS): Promise<AiAccountCheck> {
  const setup = accountSetupProblem(account);
  if (setup) return { ok: false, message: setup };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<AiAccountCheck>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, message: aiErrorMessageForCode("TIMEOUT") }), timeoutMs);
  });
  const probe = (async (): Promise<AiAccountCheck> => {
    try {
      const client = await getProviderClient(account, DEFAULT_MODELS[account.kind]);
      const result = await client.check();
      return result.ok ? { ok: true } : { ok: false, message: aiErrorMessage(result.error) };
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
