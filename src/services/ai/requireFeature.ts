import { AiError } from "./errors";
import { getAiFeature, isAiFeatureEnabled, isAiMasterEnabled, type AiFeatureId } from "./features";

/**
 * Fails, with a sentence for the user, when the feature (or all of AI) is
 * switched off. The switches are read from the database at every call: a
 * window that was open when a switch was turned off elsewhere (the pop-out
 * conversation, the pop-out composer) still shows its AI buttons, and this
 * is what keeps them from reaching a model.
 */
export async function requireAiFeature(id: AiFeatureId): Promise<void> {
  if (await isAiFeatureEnabled(id)) return;
  if (!(await isAiMasterEnabled())) {
    throw new AiError("NOT_CONFIGURED", "Le funzioni AI sono spente. Puoi riaccenderle nelle impostazioni.");
  }
  throw new AiError("NOT_CONFIGURED", `La funzione «${getAiFeature(id).label}» è spenta nelle impostazioni.`);
}
