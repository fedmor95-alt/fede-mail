import { useEffect } from "react";
import { ThreadView } from "../email/ThreadView";
import { useThreadStore } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import { useSelectedThreadId } from "@/hooks/useRouteNavigation";
import { EmptyState } from "../ui/EmptyState";
import { ReadingPaneIllustration } from "../ui/illustrations";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { AssistantPanel } from "../assistant/AssistantPanel";
import { useUIStore } from "@/stores/uiStore";
import { useAiFeature } from "@/hooks/useAiFeature";
import { SIDE_SLOT_WIDTH, useShownSidePanels } from "../email/ThreadSidePanels";

const MAILBOX_PANELS = ["assistant"] as const;
const NO_PANELS = [] as const;

export function ReadingPane() {
  const selectedThreadId = useSelectedThreadId();
  const selectedThread = useThreadStore((s) => selectedThreadId ? s.threadMap.get(selectedThreadId) ?? null : null);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const accountMismatch = !!selectedThread && selectedThread.accountId !== activeAccountId;
  const assistantPanelVisible = useUIStore((s) => s.assistantPanelVisible);
  const closeSidePanel = useUIStore((s) => s.closeSidePanel);
  const assistantUsable = useAiFeature("assistant_panel");

  // The active account follows the opened thread (unified view, or a search
  // result from another account), so the reader, replies and actions all
  // run against the thread's own account.
  useEffect(() => {
    if (selectedThread && accountMismatch) {
      useAccountStore.setState({ activeAccountId: selectedThread.accountId });
    }
  }, [selectedThread, accountMismatch]);

  // No conversation open: the assistant, when asked for, talks about the
  // mailbox of the active account. It is then the only panel on screen.
  const mailboxAssistant = !selectedThread && assistantPanelVisible && assistantUsable && !!activeAccountId;
  useShownSidePanels(mailboxAssistant ? MAILBOX_PANELS : NO_PANELS);

  if (mailboxAssistant && activeAccountId) {
    return (
      <div className="flex-1 min-w-0 flex bg-bg-primary glass-panel @container">
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <EmptyState illustration={ReadingPaneIllustration} title="Velo Fedmor" subtitle="Seleziona un'email da leggere" />
        </div>
        <div className={`${SIDE_SLOT_WIDTH} shrink-0 flex`}>
          <ErrorBoundary name="AssistantPanel">
            <AssistantPanel
              key={activeAccountId}
              accountId={activeAccountId}
              threadId={null}
              onClose={() => closeSidePanel("assistant")}
            />
          </ErrorBoundary>
        </div>
      </div>
    );
  }

  if (!selectedThread) {
    return (
      <div className="flex-1 flex flex-col bg-bg-primary glass-panel">
        <EmptyState illustration={ReadingPaneIllustration} title="Velo Fedmor" subtitle="Seleziona un'email da leggere" />
      </div>
    );
  }

  if (accountMismatch) return <div className="flex-1 bg-bg-primary glass-panel" />;

  return (
    <div className="flex-1 bg-bg-primary overflow-hidden glass-panel">
      <ThreadView
        key={`${selectedThread.accountId}:${selectedThread.id}`}
        thread={selectedThread}
        assistantUsable={assistantUsable}
      />
    </div>
  );
}
