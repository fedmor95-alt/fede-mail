import { useCallback, useEffect, useState } from "react";
import {
  AI_FEATURES,
  AI_FEATURE_GROUPS,
  getAiFeatureStates,
  onAiFeaturesChanged,
  setAiFeatureEnabled,
  setAiMasterEnabled,
  type AiFeatureId,
} from "@/services/ai/features";
import { ToggleRow } from "../SettingsControls";

type States = { master: boolean; features: Record<AiFeatureId, boolean> };

/** The master switch and one switch per feature, grouped by where the feature shows up. */
export function AiFeatureToggles() {
  const [states, setStates] = useState<States | null>(null);

  const reload = useCallback(() => {
    getAiFeatureStates()
      .then(setStates)
      .catch(() => {});
  }, []);

  useEffect(() => {
    reload();
    return onAiFeaturesChanged(reload);
  }, [reload]);

  if (!states) return null;

  return (
    <div className="space-y-4">
      <ToggleRow
        label="Funzioni AI"
        description="Interruttore generale: da spento, l'app non manda niente a nessun modello. «Chiedi all'AI sulla tua posta» e «Crea attività dall'email (AI)» dipendono solo da questo interruttore."
        checked={states.master}
        onToggle={() => void setAiMasterEnabled(!states.master)}
      />
      {AI_FEATURE_GROUPS.map((group) => (
        <div key={group.id} className="space-y-3">
          <h4 className="text-xs font-medium text-text-tertiary">{group.label}</h4>
          {AI_FEATURES.filter((f) => f.group === group.id).map((feature) => (
            <ToggleRow
              key={feature.id}
              label={feature.label}
              description={feature.description}
              checked={states.features[feature.id]}
              disabled={!states.master}
              onToggle={() => void setAiFeatureEnabled(feature.id, !states.features[feature.id])}
            />
          ))}
        </div>
      ))}
    </div>
  );
}
