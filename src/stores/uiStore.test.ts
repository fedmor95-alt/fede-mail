import { describe, it, expect, beforeEach, vi } from "vitest";
import { SIDE_PANELS, frontSidePanel, useUIStore } from "./uiStore";

vi.mock("@/services/db/settings", () => ({
  setSetting: vi.fn(() => Promise.resolve()),
}));

import { setSetting } from "@/services/db/settings";

describe("uiStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUIStore.setState({
      theme: "system",
      sidebarCollapsed: false,
      readingPanePosition: "right",
      readFilter: "all",
      fontScale: "default",
      colorTheme: "windows",
      inboxViewMode: "unified",
    });
  });

  it("should have correct default values", () => {
    const state = useUIStore.getState();
    expect(state.theme).toBe("system");
    expect(state.sidebarCollapsed).toBe(false);
    expect(state.readingPanePosition).toBe("right");
  });

  it("should set theme", () => {
    useUIStore.getState().setTheme("dark");
    expect(useUIStore.getState().theme).toBe("dark");
  });

  it("should toggle sidebar", () => {
    useUIStore.getState().toggleSidebar();
    expect(useUIStore.getState().sidebarCollapsed).toBe(true);

    useUIStore.getState().toggleSidebar();
    expect(useUIStore.getState().sidebarCollapsed).toBe(false);
  });

  it("should persist sidebar state on toggle", () => {
    useUIStore.getState().toggleSidebar();
    expect(setSetting).toHaveBeenCalledWith("sidebar_collapsed", "true");

    useUIStore.getState().toggleSidebar();
    expect(setSetting).toHaveBeenCalledWith("sidebar_collapsed", "false");
  });

  it("should set sidebar collapsed directly", () => {
    useUIStore.getState().setSidebarCollapsed(true);
    expect(useUIStore.getState().sidebarCollapsed).toBe(true);

    useUIStore.getState().setSidebarCollapsed(false);
    expect(useUIStore.getState().sidebarCollapsed).toBe(false);
  });

  it("should set reading pane position", () => {
    useUIStore.getState().setReadingPanePosition("bottom");
    expect(useUIStore.getState().readingPanePosition).toBe("bottom");
  });

  it("setReadingPanePosition should persist to DB settings", () => {
    useUIStore.getState().setReadingPanePosition("bottom");
    expect(setSetting).toHaveBeenCalledWith("reading_pane_position", "bottom");
    expect(useUIStore.getState().readingPanePosition).toBe("bottom");

    useUIStore.getState().setReadingPanePosition("hidden");
    expect(setSetting).toHaveBeenCalledWith("reading_pane_position", "hidden");
    expect(useUIStore.getState().readingPanePosition).toBe("hidden");
  });

  it("setReadFilter should persist to DB settings", () => {
    useUIStore.getState().setReadFilter("unread");
    expect(setSetting).toHaveBeenCalledWith("read_filter", "unread");
    expect(useUIStore.getState().readFilter).toBe("unread");

    useUIStore.getState().setReadFilter("read");
    expect(setSetting).toHaveBeenCalledWith("read_filter", "read");
    expect(useUIStore.getState().readFilter).toBe("read");
  });

  it("setEmailDensity should persist to DB and update state", () => {
    expect(useUIStore.getState().emailDensity).toBe("default");

    useUIStore.getState().setEmailDensity("compact");
    expect(setSetting).toHaveBeenCalledWith("email_density", "compact");
    expect(useUIStore.getState().emailDensity).toBe("compact");

    useUIStore.getState().setEmailDensity("spacious");
    expect(setSetting).toHaveBeenCalledWith("email_density", "spacious");
    expect(useUIStore.getState().emailDensity).toBe("spacious");
  });

  it("setDefaultReplyMode should persist to DB and update state", () => {
    expect(useUIStore.getState().defaultReplyMode).toBe("reply");

    useUIStore.getState().setDefaultReplyMode("replyAll");
    expect(setSetting).toHaveBeenCalledWith("default_reply_mode", "replyAll");
    expect(useUIStore.getState().defaultReplyMode).toBe("replyAll");

    useUIStore.getState().setDefaultReplyMode("reply");
    expect(setSetting).toHaveBeenCalledWith("default_reply_mode", "reply");
    expect(useUIStore.getState().defaultReplyMode).toBe("reply");
  });

  it("setMarkAsReadBehavior should persist to DB and update state", () => {
    expect(useUIStore.getState().markAsReadBehavior).toBe("instant");

    useUIStore.getState().setMarkAsReadBehavior("2s");
    expect(setSetting).toHaveBeenCalledWith("mark_as_read_behavior", "2s");
    expect(useUIStore.getState().markAsReadBehavior).toBe("2s");

    useUIStore.getState().setMarkAsReadBehavior("manual");
    expect(setSetting).toHaveBeenCalledWith("mark_as_read_behavior", "manual");
    expect(useUIStore.getState().markAsReadBehavior).toBe("manual");
  });

  it("setFontScale should persist to DB and update state", () => {
    expect(useUIStore.getState().fontScale).toBe("default");

    useUIStore.getState().setFontScale("large");
    expect(setSetting).toHaveBeenCalledWith("font_size", "large");
    expect(useUIStore.getState().fontScale).toBe("large");

    useUIStore.getState().setFontScale("small");
    expect(setSetting).toHaveBeenCalledWith("font_size", "small");
    expect(useUIStore.getState().fontScale).toBe("small");

    useUIStore.getState().setFontScale("xlarge");
    expect(setSetting).toHaveBeenCalledWith("font_size", "xlarge");
    expect(useUIStore.getState().fontScale).toBe("xlarge");
  });

  it("setSendAndArchive should persist to DB and update state", () => {
    expect(useUIStore.getState().sendAndArchive).toBe(false);

    useUIStore.getState().setSendAndArchive(true);
    expect(setSetting).toHaveBeenCalledWith("send_and_archive", "true");
    expect(useUIStore.getState().sendAndArchive).toBe(true);

    useUIStore.getState().setSendAndArchive(false);
    expect(setSetting).toHaveBeenCalledWith("send_and_archive", "false");
    expect(useUIStore.getState().sendAndArchive).toBe(false);
  });

  it("setColorTheme should persist to DB and update state", () => {
    expect(useUIStore.getState().colorTheme).toBe("windows");

    useUIStore.getState().setColorTheme("rose");
    expect(setSetting).toHaveBeenCalledWith("color_theme", "rose");
    expect(useUIStore.getState().colorTheme).toBe("rose");

    useUIStore.getState().setColorTheme("emerald");
    expect(setSetting).toHaveBeenCalledWith("color_theme", "emerald");
    expect(useUIStore.getState().colorTheme).toBe("emerald");
  });

  it("sidebarNavConfig should default to null", () => {
    expect(useUIStore.getState().sidebarNavConfig).toBe(null);
  });

  it("setSidebarNavConfig should persist to DB and update state", () => {
    const config = [
      { id: "inbox", visible: true },
      { id: "starred", visible: false },
      { id: "sent", visible: true },
    ];
    useUIStore.getState().setSidebarNavConfig(config);
    expect(setSetting).toHaveBeenCalledWith("sidebar_nav_config", JSON.stringify(config));
    expect(useUIStore.getState().sidebarNavConfig).toEqual(config);
  });

  it("restoreSidebarNavConfig should update state without persisting", () => {
    const config = [
      { id: "inbox", visible: true },
      { id: "tasks", visible: true },
    ];
    vi.clearAllMocks();
    useUIStore.getState().restoreSidebarNavConfig(config);
    expect(useUIStore.getState().sidebarNavConfig).toEqual(config);
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("inboxViewMode should default to unified", () => {
    expect(useUIStore.getState().inboxViewMode).toBe("unified");
  });

  it("setInboxViewMode should persist to DB and update state", () => {
    useUIStore.getState().setInboxViewMode("split");
    expect(setSetting).toHaveBeenCalledWith("inbox_view_mode", "split");
    expect(useUIStore.getState().inboxViewMode).toBe("split");

    useUIStore.getState().setInboxViewMode("unified");
    expect(setSetting).toHaveBeenCalledWith("inbox_view_mode", "unified");
    expect(useUIStore.getState().inboxViewMode).toBe("unified");
  });

  it("reduceMotion should default to false", () => {
    expect(useUIStore.getState().reduceMotion).toBe(false);
  });

  it("setReduceMotion should persist to DB and update state", () => {
    useUIStore.getState().setReduceMotion(true);
    expect(setSetting).toHaveBeenCalledWith("reduce_motion", "true");
    expect(useUIStore.getState().reduceMotion).toBe(true);

    useUIStore.getState().setReduceMotion(false);
    expect(setSetting).toHaveBeenCalledWith("reduce_motion", "false");
    expect(useUIStore.getState().reduceMotion).toBe(false);
  });

});

describe("the panels on the right of the conversation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUIStore.setState({
      assistantPanelVisible: false,
      contactSidebarVisible: false,
      taskSidebarVisible: false,
      sidePanelFront: null,
      sidePanelsShown: [],
      assistantFocusRequest: 0,
    });
  });

  it("keeps the assistant closed until it is asked for", async () => {
    const { useUIStore: fresh } = await vi.importActual<typeof import("./uiStore")>("./uiStore");
    expect(fresh.getInitialState().assistantPanelVisible).toBe(false);
    expect(fresh.getInitialState().sidePanelFront).toBeNull();
  });

  it("opens the assistant in front, remembers it and asks for the focus", () => {
    useUIStore.getState().toggleAssistantPanel();
    expect(useUIStore.getState()).toMatchObject({
      assistantPanelVisible: true,
      sidePanelFront: "assistant",
      assistantFocusRequest: 1,
    });
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "true");

    useUIStore.getState().toggleAssistantPanel();
    expect(useUIStore.getState().assistantPanelVisible).toBe(false);
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "false");
    expect(useUIStore.getState().assistantFocusRequest).toBe(1);
  });

  it("brings the assistant forward when it is on screen behind another panel", () => {
    useUIStore.setState({ assistantPanelVisible: true, taskSidebarVisible: true, sidePanelFront: "tasks" });
    useUIStore.getState().setSidePanelsShown(["assistant", "tasks"]);
    useUIStore.getState().toggleAssistantPanel();
    expect(useUIStore.getState()).toMatchObject({ assistantPanelVisible: true, sidePanelFront: "assistant", assistantFocusRequest: 1 });
    // Nothing was opened or closed; only what is in front is remembered.
    expect(setSetting).toHaveBeenCalledTimes(1);
    expect(setSetting).toHaveBeenCalledWith("side_panel_front", "assistant");
  });

  it("closes the assistant at the first press when it is the only panel on screen, whatever was in front before", () => {
    // No conversation open: the tasks are switched on and were asked for last,
    // but only the chat about the mailbox is on screen.
    useUIStore.setState({ assistantPanelVisible: true, taskSidebarVisible: true, sidePanelFront: "tasks" });
    useUIStore.getState().setSidePanelsShown(["assistant"]);
    useUIStore.getState().toggleAssistantPanel();
    expect(useUIStore.getState().assistantPanelVisible).toBe(false);
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "false");
    expect(useUIStore.getState().taskSidebarVisible).toBe(true);
  });

  it("shows the assistant without ever closing it", () => {
    useUIStore.getState().showAssistantPanel();
    expect(useUIStore.getState()).toMatchObject({ assistantPanelVisible: true, sidePanelFront: "assistant", assistantFocusRequest: 1 });
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "true");

    vi.mocked(setSetting).mockClear();
    useUIStore.setState({ sidePanelFront: "tasks" });
    useUIStore.getState().showAssistantPanel();
    expect(useUIStore.getState()).toMatchObject({ assistantPanelVisible: true, sidePanelFront: "assistant", assistantFocusRequest: 2 });
    expect(setSetting).not.toHaveBeenCalledWith("assistant_panel_visible", expect.anything());
  });

  it("puts back the panel that was in front without writing it again, and ignores anything else", () => {
    useUIStore.getState().restoreSidePanelFront("tasks");
    expect(useUIStore.getState().sidePanelFront).toBe("tasks");
    for (const junk of [null, "", "settings", "TASKS"]) {
      useUIStore.getState().restoreSidePanelFront(junk);
      expect(useUIStore.getState().sidePanelFront).toBe("tasks");
    }
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("remembers the panel in front when a tab is chosen, and keeps the list of what is on screen as it is told", () => {
    useUIStore.getState().setSidePanelFront("contact");
    expect(useUIStore.getState().sidePanelFront).toBe("contact");
    expect(setSetting).toHaveBeenCalledWith("side_panel_front", "contact");

    useUIStore.getState().setSidePanelsShown(["assistant", "contact"]);
    const shown = useUIStore.getState().sidePanelsShown;
    expect(shown).toEqual(["assistant", "contact"]);
    // The same list again changes nothing (no needless render).
    useUIStore.getState().setSidePanelsShown(["assistant", "contact"]);
    expect(useUIStore.getState().sidePanelsShown).toBe(shown);
  });

  it("restores the assistant's state without writing it back", () => {
    useUIStore.getState().setAssistantPanelVisible(true);
    expect(useUIStore.getState().assistantPanelVisible).toBe(true);
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("keeps the contact and task toggles as plain toggles, in front when opened", () => {
    useUIStore.setState({ assistantPanelVisible: true, sidePanelFront: "assistant" });
    useUIStore.getState().toggleTaskSidebar();
    expect(useUIStore.getState()).toMatchObject({ taskSidebarVisible: true, sidePanelFront: "tasks" });
    expect(setSetting).toHaveBeenCalledWith("task_sidebar_visible", "true");
    useUIStore.getState().toggleTaskSidebar();
    expect(useUIStore.getState().taskSidebarVisible).toBe(false);
    expect(setSetting).toHaveBeenCalledWith("task_sidebar_visible", "false");

    useUIStore.getState().toggleContactSidebar();
    expect(useUIStore.getState()).toMatchObject({ contactSidebarVisible: true, sidePanelFront: "contact" });
    expect(setSetting).toHaveBeenCalledWith("contact_sidebar_visible", "true");
    // Open behind the assistant, the plain toggle still closes it.
    useUIStore.setState({ sidePanelFront: "assistant" });
    useUIStore.getState().toggleContactSidebar();
    expect(useUIStore.getState().contactSidebarVisible).toBe(false);
    // The assistant was never touched.
    expect(useUIStore.getState().assistantPanelVisible).toBe(true);
  });

  it("closes a panel from its own button and remembers it; a closed one stays as it is", () => {
    useUIStore.setState({ assistantPanelVisible: true, taskSidebarVisible: true });
    useUIStore.getState().closeSidePanel("tasks");
    expect(useUIStore.getState()).toMatchObject({ taskSidebarVisible: false, assistantPanelVisible: true });
    expect(setSetting).toHaveBeenCalledWith("task_sidebar_visible", "false");

    vi.mocked(setSetting).mockClear();
    useUIStore.getState().closeSidePanel("contact");
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("puts in front the panel asked for last, otherwise the first open one", () => {
    expect(frontSidePanel(["assistant", "contact", "tasks"], null)).toBe("assistant");
    expect(frontSidePanel(["assistant", "contact", "tasks"], "tasks")).toBe("tasks");
    // The one asked for is closed: the first of those open.
    expect(frontSidePanel(["contact", "tasks"], "assistant")).toBe("contact");
    expect(frontSidePanel([], "assistant")).toBeNull();
    expect(SIDE_PANELS).toEqual(["assistant", "contact", "tasks"]);
  });
});
