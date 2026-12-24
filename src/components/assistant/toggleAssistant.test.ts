import { describe, it, expect, beforeEach, vi } from "vitest";

const { isAiFeatureUsable, location, navigateToLabel } = vi.hoisted(() => ({
  isAiFeatureUsable: vi.fn(),
  location: { pathname: "/mail/inbox" },
  navigateToLabel: vi.fn(),
}));
vi.mock("@/services/ai/features", () => ({ isAiFeatureUsable }));
vi.mock("@/services/db/settings", () => ({ setSetting: vi.fn(async () => {}) }));
vi.mock("@/router", () => ({ router: { state: { location } } }));
vi.mock("@/router/navigate", () => ({ navigateToLabel }));

import { setSetting } from "@/services/db/settings";
import { useUIStore } from "@/stores/uiStore";
import { ASSISTANT_TOGGLE_EVENT, hasPlaceForAssistant, toggleAssistantIfUsable } from "./toggleAssistant";

beforeEach(() => {
  vi.clearAllMocks();
  location.pathname = "/mail/inbox";
  isAiFeatureUsable.mockResolvedValue(true);
  useUIStore.setState({
    assistantPanelVisible: false,
    contactSidebarVisible: false,
    taskSidebarVisible: false,
    sidePanelFront: null,
    sidePanelsShown: [],
    assistantFocusRequest: 0,
    readingPanePosition: "right",
  });
});

describe("toggleAssistantIfUsable", () => {
  it("is what the shortcut and the command palette ask for", () => {
    expect(ASSISTANT_TOGGLE_EVENT).toBe("velo-toggle-assistant");
  });

  it("opens and closes the panel, and remembers it, when the assistant can be used", async () => {
    expect(await toggleAssistantIfUsable()).toBe(true);
    expect(isAiFeatureUsable).toHaveBeenCalledWith("assistant_panel");
    expect(useUIStore.getState().assistantPanelVisible).toBe(true);
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "true");

    await toggleAssistantIfUsable();
    expect(useUIStore.getState().assistantPanelVisible).toBe(false);
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "false");
    expect(navigateToLabel).not.toHaveBeenCalled();
  });

  it("does nothing while the reading pane is hidden: the panel would have no place", async () => {
    useUIStore.setState({ readingPanePosition: "hidden" });
    expect(hasPlaceForAssistant()).toBe(false);
    expect(await toggleAssistantIfUsable()).toBe(false);
    expect(useUIStore.getState().assistantPanelVisible).toBe(false);
    expect(navigateToLabel).not.toHaveBeenCalled();

    useUIStore.setState({ readingPanePosition: "bottom" });
    expect(hasPlaceForAssistant()).toBe(true);
    expect(await toggleAssistantIfUsable()).toBe(true);
    expect(useUIStore.getState().assistantPanelVisible).toBe(true);
  });

  it("does nothing when the assistant is off or no AI account is ready", async () => {
    isAiFeatureUsable.mockResolvedValue(false);
    expect(await toggleAssistantIfUsable()).toBe(false);
    isAiFeatureUsable.mockRejectedValue(new Error("db closed"));
    expect(await toggleAssistantIfUsable()).toBe(false);
    location.pathname = "/settings/ai";
    expect(await toggleAssistantIfUsable()).toBe(false);
    expect(useUIStore.getState().assistantPanelVisible).toBe(false);
    expect(setSetting).not.toHaveBeenCalled();
    expect(navigateToLabel).not.toHaveBeenCalled();
  });

  it.each(["/mail/inbox", "/mail/inbox/thread/t-1", "/label/L1", "/label/L1/thread/t-1", "/smart-folder/sf-1", "/mail/tasks"])(
    "knows the reading pane is there on %s",
    (pathname) => {
      location.pathname = pathname;
      expect(hasPlaceForAssistant()).toBe(true);
    },
  );

  // Pages with no reading pane: toggling there would change a panel nobody sees.
  describe.each(["/settings/ai", "/settings", "/calendar", "/tasks", "/attachments", "/help/shortcuts", "/"])("on %s", (pathname) => {
    beforeEach(() => {
      location.pathname = pathname;
    });

    it("has no place for the panel", () => {
      expect(hasPlaceForAssistant()).toBe(false);
    });

    it("goes to the inbox and shows the assistant there", async () => {
      expect(await toggleAssistantIfUsable()).toBe(true);
      expect(navigateToLabel).toHaveBeenCalledWith("inbox");
      expect(useUIStore.getState()).toMatchObject({
        assistantPanelVisible: true,
        sidePanelFront: "assistant",
        assistantFocusRequest: 1,
      });
      expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "true");
    });

    it("never closes, unseen, a panel that was left open", async () => {
      useUIStore.setState({ assistantPanelVisible: true });
      expect(await toggleAssistantIfUsable()).toBe(true);
      expect(navigateToLabel).toHaveBeenCalledWith("inbox");
      expect(useUIStore.getState().assistantPanelVisible).toBe(true);
      expect(setSetting).not.toHaveBeenCalledWith("assistant_panel_visible", "false");
    });
  });
});
