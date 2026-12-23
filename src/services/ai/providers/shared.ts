import { AiError, toAiError } from "../errors";
import type { AiAccountKind } from "../types";

/**
 * What a provider throws from a failed call: ABORTED when the caller's signal
 * fired (the SDKs report that in several shapes), otherwise the classified error.
 */
export function classify(err: unknown, kind: AiAccountKind, signal?: AbortSignal): AiError {
  if (err instanceof AiError) return err;
  if (signal?.aborted) return new AiError("ABORTED");
  return toAiError(err, kind);
}

export async function checkWith(
  kind: AiAccountKind,
  probe: () => Promise<unknown>,
): Promise<{ ok: true } | { ok: false; error: AiError }> {
  try {
    await probe();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: classify(err, kind) };
  }
}
