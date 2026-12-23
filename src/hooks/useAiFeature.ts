import { useEffect, useState } from "react";
import { onAiConfigChanged } from "@/services/ai/configEvents";
import { isAiFeatureUsable, onAiFeaturesChanged, type AiFeatureId } from "@/services/ai/features";

/**
 * True when the feature can be offered: its switch (and the master switch)
 * is on and an account can serve it. False until that is known, and it
 * follows changes made in the settings while the view stays open.
 */
export function useAiFeature(id: AiFeatureId): boolean {
  const [usable, setUsable] = useState(false);

  useEffect(() => {
    let current = true;
    const check = () => {
      isAiFeatureUsable(id)
        .then((value) => {
          if (current) setUsable(value);
        })
        .catch(() => {
          if (current) setUsable(false);
        });
    };
    check();
    const stopFeatures = onAiFeaturesChanged(check);
    const stopConfig = onAiConfigChanged(check);
    return () => {
      current = false;
      stopFeatures();
      stopConfig();
    };
  }, [id]);

  return usable;
}
