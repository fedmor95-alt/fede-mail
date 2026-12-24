import { describe, it, expect, beforeEach, vi } from "vitest";

const { isAiFeatureUsable } = vi.hoisted(() => ({ isAiFeatureUsable: vi.fn() }));
vi.mock("@/services/ai/features", () => ({ isAiFeatureUsable }));
vi.mock("@/services/db/settings", () => ({ setSetting: vi.fn(async () => {}) }));

import { setSetting } from "@/services/db/settings";
import { useUIStore } from "@/stores/uiStore";
import { ASSISTANT_TOGGLE_EVENT, hasPlaceForAssistant, toggleAssistantIfUsable } from "./toggleAssistant";

beforeEach(() => {
  vi.clearAllMocks();
  useUIStore.setState({
    assistantPanelVisible: false,
    contactSidebarVisible: false,
    taskSidebarVisible: false,
    sidePanelFront: null,
    assistantFocusRequest: 0,
    readingPanePosition: "right",
  });
});

describe("toggleAssistantIfUsable", () => {
  it("is what the shortcut and the command palette ask for", () => {
    expect(ASSISTANT_TOGGLE_EVENT).toBe("velo-toggle-assistant");
  });

  it("opens and closes the panel, and remembers it, when the assistant can be used", async () => {
    isAiFeatureUsable.mockResolvedValue(true);
    expect(await toggleAssistantIfUsable()).toBe(true);
    expect(isAiFeatureUsable).toHaveBeenCalledWith("assistant_panel");
    expect(useUIStore.getState().assistantPanelVisible).toBe(true);
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "true");

    await toggleAssistantIfUsable();
    expect(useUIStore.getState().assistantPanelVisible).toBe(false);
    expect(setSetting).toHaveBeenCalledWith("assistant_panel_visible", "false");
  });

  it("does nothing while the reading pane is hidden: the panel would have no place", async () => {
    isAiFeatureUsable.mockResolvedValue(true);
    useUIStore.setState({ readingPanePosition: "hidden" });
    expect(hasPlaceForAssistant()).toBe(false);
    expect(await toggleAssistantIfUsable()).toBe(false);
    expect(useUIStore.getState().assistantPanelVisible).toBe(false);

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
    expect(useUIStore.getState().assistantPanelVisible).toBe(false);
    expect(setSetting).not.toHaveBeenCalled();
  });
});
