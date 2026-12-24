import type { DbMessage } from "@/services/db/messages";
import { frontSidePanel, SIDE_PANELS, useUIStore, type SidePanelId } from "@/stores/uiStore";
import { AssistantPanel } from "@/components/assistant/AssistantPanel";
import { TaskSidebar } from "@/components/tasks/TaskSidebar";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { ContactSidebar } from "./ContactSidebar";

const TAB_LABEL: Record<SidePanelId, string> = {
  assistant: "Assistente",
  contact: "Contatto",
  tasks: "Attività",
};

/**
 * The panels that can be shown next to this conversation, in the slot's
 * order: those the user opened, minus the ones with nothing to show.
 */
export function shownSidePanels(
  open: { assistant: boolean; contact: boolean; tasks: boolean },
  can: { assistant: boolean; contact: boolean },
): SidePanelId[] {
  return SIDE_PANELS.filter((panel) => {
    if (panel === "assistant") return open.assistant && can.assistant;
    if (panel === "contact") return open.contact && can.contact;
    return open.tasks;
  });
}

interface ThreadSidePanelsProps {
  /** The panels to offer, from `shownSidePanels`. */
  shown: SidePanelId[];
  accountId: string;
  threadId: string;
  messages: DbMessage[];
  /** Who the contact panel is about. */
  contact: { email: string; name: string | null } | null;
  /** Puts a draft written by the assistant in the reply editor. */
  onUseDraft: (text: string) => void;
}

/**
 * The one slot on the right of the open conversation. The assistant, the
 * contact and the tasks never sit side by side: with more than one open, a
 * row of tabs chooses which is in front. In a narrow pane the slot lies
 * over the conversation, and a click outside closes the panel in front.
 */
export function ThreadSidePanels({ shown, accountId, threadId, messages, contact, onUseDraft }: ThreadSidePanelsProps) {
  const asked = useUIStore((s) => s.sidePanelFront);
  const setFront = useUIStore((s) => s.setSidePanelFront);
  const closeSidePanel = useUIStore((s) => s.closeSidePanel);

  const front = frontSidePanel(shown, asked);
  if (!front) return null;

  return (
    <>
      {/* Backdrop for overlay mode (narrow widths) */}
      <div
        className="absolute inset-0 z-10 bg-black/20 @[640px]:hidden"
        data-testid="side-panels-backdrop"
        onClick={() => closeSidePanel(front)}
      />
      <div
        className="absolute right-0 top-0 bottom-0 z-20 shadow-xl flex flex-col bg-bg-primary @[640px]:relative @[640px]:z-auto @[640px]:shadow-none"
        data-testid="thread-side-panels"
        data-front={front}
      >
        {shown.length > 1 && (
          <div role="tablist" aria-label="Pannelli laterali" className="flex border-l border-b border-border-primary bg-bg-secondary shrink-0">
            {shown.map((panel) => (
              <button
                key={panel}
                type="button"
                role="tab"
                aria-selected={panel === front}
                onClick={() => setFront(panel)}
                className={`flex-1 px-2 py-1.5 text-xs font-medium border-b-2 -mb-px transition-colors ${
                  panel === front
                    ? "text-accent border-accent"
                    : "text-text-tertiary border-transparent hover:text-text-primary"
                }`}
              >
                {panel === "assistant" && <span aria-hidden="true" className="mr-1">✦</span>}
                {TAB_LABEL[panel]}
              </button>
            ))}
          </div>
        )}
        <div className="flex-1 min-h-0 flex">
          {front === "assistant" && (
            <ErrorBoundary name="AssistantPanel">
              <AssistantPanel
                accountId={accountId}
                threadId={threadId}
                messages={messages}
                onClose={() => closeSidePanel("assistant")}
                onUseDraft={onUseDraft}
              />
            </ErrorBoundary>
          )}
          {front === "contact" && contact && (
            <ContactSidebar
              email={contact.email}
              name={contact.name}
              accountId={accountId}
              onClose={() => closeSidePanel("contact")}
            />
          )}
          {front === "tasks" && <TaskSidebar accountId={accountId} threadId={threadId} />}
        </div>
      </div>
    </>
  );
}
