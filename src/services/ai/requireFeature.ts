import { AiError } from "./errors";
import { isAiFeatureEnabled, isAiMasterEnabled, type AiFeatureId } from "./features";
import { AI_OFF_SENTENCE, featureOffSentence } from "./featureSwitches";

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
    throw new AiError("NOT_CONFIGURED", AI_OFF_SENTENCE);
  }
  throw new AiError("NOT_CONFIGURED", featureOffSentence(id));
}
