import { deleteSetting, getSetting, setSetting } from "@/services/db/settings";

/** The last searches, newest first, as a JSON list of texts. They stay on this computer. */
const RECENT_SEARCHES_SETTING = "recent_searches";
export const MAX_RECENT_SEARCHES = 8;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export async function getRecentSearches(): Promise<string[]> {
  const raw = await getSetting(RECENT_SEARCHES_SETTING);
  if (!raw) return [];
  try {
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((q): q is string => typeof q === "string").slice(0, MAX_RECENT_SEARCHES) : [];
  } catch {
    return [];
  }
}

// One change at a time: each starts from what the one before has written.
let last: Promise<unknown> = Promise.resolve();
function change(edit: (list: string[]) => string[]): Promise<string[]> {
  const next = last.then(async () => {
    const list = edit(await getRecentSearches());
    if (list.length === 0) await deleteSetting(RECENT_SEARCHES_SETTING);
    else await setSetting(RECENT_SEARCHES_SETTING, JSON.stringify(list));
    return list;
  });
  last = next.catch(() => {});
  return next;
}

/** Puts a search first. `replaces` is an earlier wording of the same search ("fatt" before "fattura"). */
export function addRecentSearch(query: string, replaces?: string | null): Promise<string[]> {
  const text = query.trim();
  return change((list) =>
    [text, ...list.filter((q) => !same(q, text) && !(replaces && same(q, replaces)))].slice(0, MAX_RECENT_SEARCHES),
  );
}

export function removeRecentSearch(query: string): Promise<string[]> {
  return change((list) => list.filter((q) => !same(q, query)));
}

export function clearRecentSearches(): Promise<string[]> {
  return change(() => []);
}
