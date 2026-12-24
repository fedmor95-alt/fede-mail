import { useEffect } from "react";
import { Check, ChevronRight, Settings } from "lucide-react";
import { AiMark } from "@/components/ui/AiMark";
import { useAiFeature } from "@/hooks/useAiFeature";
import { useSelectedThreadId } from "@/hooks/useRouteNavigation";
import { navigateToSettings } from "@/router/navigate";
import { priorityChips } from "@/services/ai/triageLabels";
import type { Thread } from "@/stores/threadStore";
import { followThreadActions, useTriageStore, type PriorityReadFilter } from "@/stores/triageStore";
import { formatRelativeDate } from "@/utils/date";

interface PrioritySectionProps {
  /** The mail account the list shows; null lists across every account. */
  accountId: string | null;
  /** The list's read filter, which the section follows: "Non lette" shows only unread threads here too. */
  readFilter?: PriorityReadFilter;
  onOpen: (thread: Thread) => void;
}

/**
 * "Prioritarie": the few inbox threads that wait for the user, above the
 * list. The threads stay in the list below too; these rows are not part of
 * its order, so keyboard navigation and range selection are untouched.
 */
export function PrioritySection({ accountId, readFilter = "all", onOpen }: PrioritySectionProps) {
  const enabled = useAiFeature("priority_inbox");
  const priority = useTriageStore((s) => s.priority);
  const collapsed = useTriageStore((s) => s.priorityCollapsed);
  const revision = useTriageStore((s) => s.revision);
  const loadPriority = useTriageStore((s) => s.loadPriority);
  const loadPriorityCollapsed = useTriageStore((s) => s.loadPriorityCollapsed);
  const setPriorityCollapsed = useTriageStore((s) => s.setPriorityCollapsed);
  const dismissPriority = useTriageStore((s) => s.dismissPriority);
  const selectedThreadId = useSelectedThreadId();

  useEffect(() => {
    void loadPriorityCollapsed();
  }, [loadPriorityCollapsed]);

  // Read again when the background job saves new results.
  useEffect(() => {
    if (enabled) void loadPriority(accountId, readFilter);
  }, [enabled, accountId, readFilter, revision, loadPriority]);

  // What the user does to a thread (archive, delete, read) shows at once.
  useEffect(() => (enabled ? followThreadActions() : undefined), [enabled]);

  // Read again after a mail sync (new mail, a reply that was sent, changes
  // made elsewhere) and after an undo.
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const handler = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void loadPriority(accountId, readFilter), 600);
    };
    window.addEventListener("velo-sync-done", handler);
    return () => {
      window.removeEventListener("velo-sync-done", handler);
      if (timer) clearTimeout(timer);
    };
  }, [enabled, accountId, readFilter, loadPriority]);

  // The list may have switched account or filter while the last read was for
  // another one, and a thread opened under "Non lette" is no longer unread.
  const items = priority.filter(
    (item) =>
      (accountId === null || item.thread.accountId === accountId) &&
      (readFilter === "all" || (readFilter === "read") === item.thread.isRead),
  );
  if (!enabled || items.length === 0) return null;

  return (
    <section aria-label="Prioritarie" className="border-b border-border-primary bg-accent/5">
      <div className="flex items-center gap-1 pl-3 pr-2 py-1.5">
        <button
          onClick={() => setPriorityCollapsed(!collapsed)}
          aria-expanded={!collapsed}
          className="flex items-center gap-1.5 flex-1 min-w-0 text-left"
        >
          <ChevronRight
            size={14}
            className={`text-text-tertiary transition-transform shrink-0 ${collapsed ? "" : "rotate-90"}`}
          />
          <span className="text-xs font-semibold text-text-primary">Prioritarie</span>
          <span className="text-xs bg-accent/15 text-accent px-1.5 rounded-full">{items.length}</span>
          <AiMark />
        </button>
        <button
          onClick={() => navigateToSettings("ai")}
          title="Apri le impostazioni AI per accendere o spegnere questa sezione"
          aria-label="Impostazioni di Prioritarie"
          className="p-1 text-text-tertiary hover:text-text-primary hover:bg-bg-hover rounded transition-colors"
        >
          <Settings size={13} />
        </button>
      </div>
      {!collapsed && (
        <ul>
          {items.map((item) => {
            const { thread, triage } = item;
            const sender = thread.fromName ?? thread.fromAddress ?? "Sconosciuto";
            return (
              <li
                key={`${thread.accountId}:${thread.id}`}
                className={`flex items-stretch border-t border-border-secondary ${
                  thread.id === selectedThreadId ? "bg-bg-selected" : ""
                }`}
              >
                <button
                  onClick={() => onOpen(thread)}
                  title={thread.subject ?? undefined}
                  aria-label={`Prioritaria: ${sender}: ${triage.summary}`}
                  className="flex-1 min-w-0 text-left pl-4 pr-2 py-2 hover:bg-bg-hover transition-colors"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`text-sm truncate ${
                        thread.isRead ? "text-text-primary/85" : "font-semibold text-text-primary"
                      }`}
                    >
                      {sender}
                    </span>
                    {priorityChips(triage).map((chip) => (
                      <span
                        key={chip}
                        className="shrink-0 text-[0.625rem] px-1.5 rounded-full leading-normal bg-accent/15 text-accent"
                      >
                        {chip}
                      </span>
                    ))}
                    <span className="ml-auto text-xs text-text-secondary whitespace-nowrap shrink-0">
                      {formatRelativeDate(thread.lastMessageAt)}
                    </span>
                  </div>
                  <div className="text-xs text-text-secondary truncate mt-0.5">{triage.summary}</div>
                </button>
                <button
                  onClick={() => void dismissPriority(item)}
                  title="Fatto: toglila da Prioritarie finché non arriva un nuovo messaggio"
                  className="shrink-0 flex items-center gap-1 px-3 text-xs text-text-tertiary hover:text-accent hover:bg-bg-hover transition-colors"
                >
                  <Check size={13} />
                  Fatto
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
