import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/components/assistant/AssistantPanel", () => ({
  AssistantPanel: (props: { accountId: string; threadId: string | null; messages?: unknown[]; onClose: () => void; onUseDraft?: (t: string) => void }) => (
    <div data-testid="assistant" data-account={props.accountId} data-thread={props.threadId ?? ""} data-messages={props.messages?.length ?? 0}>
      <button onClick={props.onClose}>close assistant</button>
      <button onClick={() => props.onUseDraft?.("Bozza")}>use draft</button>
    </div>
  ),
}));
vi.mock("./ContactSidebar", () => ({
  ContactSidebar: (props: { email: string; name: string | null; accountId: string; onClose: () => void }) => (
    <div data-testid="contact" data-email={props.email} data-name={props.name ?? ""}>
      <button onClick={props.onClose}>close contact</button>
    </div>
  ),
}));
vi.mock("@/components/tasks/TaskSidebar", () => ({
  TaskSidebar: (props: { accountId: string; threadId: string }) => <div data-testid="tasks" data-thread={props.threadId} />,
}));
vi.mock("@/services/db/settings", () => ({ setSetting: vi.fn(async () => {}) }));

import { setSetting } from "@/services/db/settings";
import { useUIStore, type SidePanelId } from "@/stores/uiStore";
import { createMockDbMessage } from "@/test/mocks";
import { ThreadSidePanels, shownSidePanels } from "./ThreadSidePanels";

const MESSAGES = [createMockDbMessage()];
const onUseDraft = vi.fn();

function open(panels: Partial<Record<SidePanelId, boolean>>) {
  useUIStore.setState({
    assistantPanelVisible: panels.assistant ?? false,
    contactSidebarVisible: panels.contact ?? false,
    taskSidebarVisible: panels.tasks ?? false,
  });
}

/** The slot as ThreadView mounts it: what is shown follows the store. */
function Slot({ canAssist = true, hasSender = true }: { canAssist?: boolean; hasSender?: boolean }) {
  const assistant = useUIStore((s) => s.assistantPanelVisible);
  const contact = useUIStore((s) => s.contactSidebarVisible);
  const tasks = useUIStore((s) => s.taskSidebarVisible);
  return (
    <ThreadSidePanels
      shown={shownSidePanels({ assistant, contact, tasks }, { assistant: canAssist, contact: hasSender })}
      accountId="acc-1"
      threadId="t-1"
      messages={MESSAGES}
      contact={hasSender ? { email: "giulia@example.com", name: "Giulia" } : null}
      onUseDraft={onUseDraft}
    />
  );
}

const shownIds = () => ["assistant", "contact", "tasks"].filter((id) => screen.queryByTestId(id) !== null);
const tabs = () => screen.queryAllByRole("tab").map((t) => `${t.textContent}${t.getAttribute("aria-selected") === "true" ? "*" : ""}`);

beforeEach(() => {
  vi.clearAllMocks();
  useUIStore.setState({ sidePanelFront: null, assistantFocusRequest: 0 });
  open({});
});

describe("shownSidePanels", () => {
  it("lists what is open and has something to show, in the slot's order", () => {
    const all = { assistant: true, contact: true, tasks: true };
    expect(shownSidePanels(all, { assistant: true, contact: true })).toEqual(["assistant", "contact", "tasks"]);
    // The assistant switched off, a conversation with no sender.
    expect(shownSidePanels(all, { assistant: false, contact: true })).toEqual(["contact", "tasks"]);
    expect(shownSidePanels(all, { assistant: true, contact: false })).toEqual(["assistant", "tasks"]);
    expect(shownSidePanels({ assistant: false, contact: false, tasks: false }, { assistant: true, contact: true })).toEqual([]);
  });
});

describe("the slot on the right of the conversation", () => {
  it("is not there when no panel is open", () => {
    const { container } = render(<Slot />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows a single open panel as it is, without tabs", () => {
    open({ assistant: true });
    render(<Slot />);
    expect(shownIds()).toEqual(["assistant"]);
    expect(tabs()).toEqual([]);
    expect(screen.getByTestId("assistant")).toHaveAttribute("data-thread", "t-1");
    expect(screen.getByTestId("assistant")).toHaveAttribute("data-messages", "1");
  });

  it("never shows two panels side by side: tabs choose the one in front", () => {
    open({ assistant: true, contact: true, tasks: true });
    render(<Slot />);
    // Nobody asked for one yet: the first of the slot is in front.
    expect(shownIds()).toEqual(["assistant"]);
    expect(tabs()).toEqual(["✦Assistente*", "Contatto", "Attività"]);

    fireEvent.click(screen.getByRole("tab", { name: "Contatto" }));
    expect(shownIds()).toEqual(["contact"]);
    expect(tabs()).toEqual(["✦Assistente", "Contatto*", "Attività"]);
    expect(screen.getByTestId("contact")).toHaveAttribute("data-email", "giulia@example.com");

    fireEvent.click(screen.getByRole("tab", { name: "Attività" }));
    expect(shownIds()).toEqual(["tasks"]);
    // Choosing a tab changes what is in front, not what is open.
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("keeps the contact panel as before when the assistant is closed", () => {
    open({ contact: true });
    render(<Slot />);
    expect(shownIds()).toEqual(["contact"]);
    expect(tabs()).toEqual([]);
  });

  it("leaves out the assistant when it cannot be used, and the contact without a sender", () => {
    open({ assistant: true, contact: true, tasks: true });
    const { unmount } = render(<Slot canAssist={false} />);
    expect(tabs()).toEqual(["Contatto*", "Attività"]);
    unmount();
    render(<Slot hasSender={false} />);
    expect(tabs()).toEqual(["✦Assistente*", "Attività"]);
  });

  it("shows the next panel when the one in front is closed, and remembers the closing", () => {
    open({ assistant: true, contact: true });
    render(<Slot />);
    fireEvent.click(screen.getByText("close assistant"));
    expect(shownIds()).toEqual(["contact"]);
    expect(tabs()).toEqual([]);
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "false");

    fireEvent.click(screen.getByText("close contact"));
    expect(shownIds()).toEqual([]);
    expect(setSetting).toHaveBeenCalledWith("contact_sidebar_visible", "false");
  });

  it("lies over the conversation in a narrow pane, where a click outside closes the panel in front", () => {
    open({ assistant: true, tasks: true });
    render(<Slot />);
    const slot = screen.getByTestId("thread-side-panels");
    // Over the conversation by default, in the row from 640px of pane width.
    expect(slot.className).toContain("absolute");
    expect(slot.className).toContain("@[640px]:relative");
    const backdrop = screen.getByTestId("side-panels-backdrop");
    expect(backdrop.className).toContain("@[640px]:hidden");

    fireEvent.click(backdrop);
    expect(useUIStore.getState().assistantPanelVisible).toBe(false);
    expect(shownIds()).toEqual(["tasks"]);
  });

  it("hands a draft from the assistant to the reader", () => {
    open({ assistant: true });
    render(<Slot />);
    fireEvent.click(screen.getByText("use draft"));
    expect(onUseDraft).toHaveBeenCalledWith("Bozza");
  });
});

describe("the buttons of the panels", () => {
  const toggle = (panel: SidePanelId, canAssist = true) => {
    const s = useUIStore.getState();
    s.toggleSidePanel(
      panel,
      shownSidePanels(
        { assistant: s.assistantPanelVisible, contact: s.contactSidebarVisible, tasks: s.taskSidebarVisible },
        { assistant: canAssist, contact: true },
      ),
    );
  };

  it("open a panel in front of the others", () => {
    open({ contact: true });
    render(<Slot />);
    toggle("assistant");
    expect(useUIStore.getState()).toMatchObject({ assistantPanelVisible: true, sidePanelFront: "assistant" });
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "true");
  });

  it("bring to the front a panel that is open behind another, instead of closing it unseen", () => {
    open({ assistant: true, contact: true });
    useUIStore.setState({ sidePanelFront: "assistant" });
    toggle("contact");
    expect(useUIStore.getState()).toMatchObject({ contactSidebarVisible: true, sidePanelFront: "contact" });
    expect(setSetting).not.toHaveBeenCalled();

    // Now it is in front: the same button closes it.
    toggle("contact");
    expect(useUIStore.getState().contactSidebarVisible).toBe(false);
    expect(setSetting).toHaveBeenCalledWith("contact_sidebar_visible", "false");
  });

  it("close at once a panel that is in front only because the assistant cannot be shown", () => {
    open({ assistant: true, contact: true });
    toggle("contact", false);
    expect(useUIStore.getState().contactSidebarVisible).toBe(false);
  });

  it("ask for the focus each time the assistant is opened or brought forward", () => {
    toggle("assistant");
    expect(useUIStore.getState().assistantFocusRequest).toBe(1);
    open({ assistant: true, tasks: true });
    useUIStore.setState({ sidePanelFront: "tasks" });
    toggle("assistant");
    expect(useUIStore.getState()).toMatchObject({ sidePanelFront: "assistant", assistantFocusRequest: 2 });
    // Closing asks for nothing.
    toggle("assistant");
    expect(useUIStore.getState()).toMatchObject({ assistantPanelVisible: false, assistantFocusRequest: 2 });
  });
});
