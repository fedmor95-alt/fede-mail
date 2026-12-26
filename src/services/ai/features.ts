import { getAiFeature, isAiFeatureEnabled, type AiFeatureId } from "./featureSwitches";
import { isAiAvailable } from "./router";

export * from "./featureSwitches";

/**
 * Whether the feature can run right now: its switch is on and the line that
 * serves it has a usable account. Asks nothing of any model.
 */
export async function isAiFeatureUsable(id: AiFeatureId): Promise<boolean> {
  try {
    return (await isAiFeatureEnabled(id)) && (await isAiAvailable(getAiFeature(id).tier));
  } catch {
    return false;
  }
}
