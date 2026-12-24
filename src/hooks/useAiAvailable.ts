import { useEffect, useState } from "react";
import { onAiConfigChanged } from "@/services/ai/configEvents";
import { onAiFeaturesChanged } from "@/services/ai/features";
import { isAiAvailable } from "@/services/ai/router";

/**
 * True when AI can be used on request: the master switch is on and an
 * account can answer. It does not look at any feature switch, so it suits
 * what the user starts by hand while the automatic version is off. False
 * until known; follows changes made in the settings.
 */
export function useAiAvailable(): boolean {
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    let current = true;
    const check = () => {
      isAiAvailable("interactive")
        .then((value) => {
          if (current) setAvailable(value);
        })
        .catch(() => {
          if (current) setAvailable(false);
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
  }, []);

  return available;
}
