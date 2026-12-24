import { useEffect, useMemo, useRef, useState } from "react";
import { useAiFeature } from "@/hooks/useAiFeature";
import { triageKey } from "@/services/ai/triage";
import { threadFingerprint } from "@/services/db/aiResults";
import type { Thread } from "@/stores/threadStore";
import { useTriageStore } from "@/stores/triageStore";

const NONE = new Map<string, string>();

/**
 * The one-line AI summary of each listed thread that has one, by thread id.
 * The summaries of the whole page are read together (one query per mail
 * account) when the set of listed threads changes, and the background job
 * adds the ones it writes: rows never load anything themselves. When a
 * listed thread changes (a message arrived, a draft was saved) the page is
 * read again: only the database can tell whether a line still describes the
 * mail the thread received. While that read is on its way the line stays as
 * it was, so that saving a draft does not make it blink.
 */
export function useListSummaries(threads: Thread[]): Map<string, string> {
  const enabled = useAiFeature("list_summaries");
  const entries = useTriageStore((s) => s.entries);
  const loadForThreads = useTriageStore((s) => s.loadForThreads);

  const listed = useRef(threads);
  listed.current = threads;
  const listKey = useMemo(
    () => threads.map((t) => `${t.accountId}:${t.id}:${t.messageCount}:${t.lastMessageAt}`).join(","),
    [threads],
  );

  /** The list the entries in the store were last read for. */
  const [readKey, setReadKey] = useState("");
  useEffect(() => {
    if (!enabled || !listKey) return;
    let current = true;
    void loadForThreads(listed.current).then(() => {
      if (current) setReadKey(listKey);
    });
    return () => {
      current = false;
    };
  }, [enabled, listKey, loadForThreads]);
  const reading = readKey !== listKey;

  return useMemo(() => {
    if (!enabled || entries.size === 0) return NONE;
    const summaries = new Map<string, string>();
    for (const thread of threads) {
      const entry = entries.get(triageKey(thread.accountId, thread.id));
      if (!entry) continue;
      // An entry read for the thread as it is now is valid. One read for an
      // earlier state is about to be confirmed or removed by the read going on.
      const current = threadFingerprint({ messageCount: thread.messageCount, lastMessageAt: thread.lastMessageAt });
      if (entry.threadState === current || reading) summaries.set(thread.id, entry.summary);
    }
    return summaries;
  }, [enabled, entries, threads, reading]);
}
