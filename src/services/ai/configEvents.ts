/**
 * AI accounts and the fallback lines are edited from the settings page while
 * the router keeps cool-downs and built clients in memory. Whoever changes
 * the configuration calls `notifyAiConfigChanged()` so those caches are
 * dropped, without the database layer importing the router.
 */
const listeners = new Set<() => void>();

export function onAiConfigChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyAiConfigChanged(): void {
  for (const listener of [...listeners]) listener();
}
