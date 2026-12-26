import { create } from "zustand";
import { setSetting } from "@/services/db/settings";
import { DEFAULT_COLOR_THEME, type ColorThemeId } from "@/constants/themes";

type Theme = "light" | "dark" | "system";
type ReadingPanePosition = "right" | "bottom" | "hidden";
type ReadFilter = "all" | "read" | "unread";
export type EmailDensity = "compact" | "default" | "spacious";
export type AvatarSize = "default" | "small" | "hidden";
export type SwipeAction = "archive" | "trash" | "snooze" | "read" | "star" | "none";
export const SWIPE_ACTIONS: readonly SwipeAction[] = ["archive", "trash", "snooze", "read", "star", "none"];
export type DefaultReplyMode = "reply" | "replyAll";
export type MarkAsReadBehavior = "instant" | "2s" | "manual";
export type FontScale = "small" | "default" | "large" | "xlarge";
export type InboxViewMode = "unified" | "split";

/** The panels that share the slot on the right of the open conversation. */
export type SidePanelId = "assistant" | "contact" | "tasks";

/** The order of the panels in the slot, and of their tabs. */
export const SIDE_PANELS: readonly SidePanelId[] = ["assistant", "contact", "tasks"];

export interface SidebarNavItem {
  id: string;
  visible: boolean;
}

interface UIState {
  theme: Theme;
  sidebarCollapsed: boolean;
  contactSidebarVisible: boolean;
  readingPanePosition: ReadingPanePosition;
  readFilter: ReadFilter;
  emailListWidth: number;
  emailDensity: EmailDensity;
  avatarSize: AvatarSize;
  /** Trackpad/touch swipe on a list row, by direction the row moves. */
  swipeLeftAction: SwipeAction;
  swipeRightAction: SwipeAction;
  defaultReplyMode: DefaultReplyMode;
  markAsReadBehavior: MarkAsReadBehavior;
  fontScale: FontScale;
  colorTheme: ColorThemeId;
  sendAndArchive: boolean;
  inboxViewMode: InboxViewMode;
  taskSidebarVisible: boolean;
  /** The assistant's chat is shown next to the open conversation. */
  assistantPanelVisible: boolean;
  /** The panel the user asked for last: the one in front when several are open. */
  sidePanelFront: SidePanelId | null;
  /** The panels on screen right now, as the reading pane reports them (none when it shows no panel). */
  sidePanelsShown: readonly SidePanelId[];
  /** Grows each time the assistant is asked for: its input then takes the focus. */
  assistantFocusRequest: number;
  sidebarNavConfig: SidebarNavItem[] | null;
  reduceMotion: boolean;
  isOnline: boolean;
  pendingOpsCount: number;
  isSyncingFolder: string | null;
  setTheme: (theme: Theme) => void;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleContactSidebar: () => void;
  setContactSidebarVisible: (visible: boolean) => void;
  setReadingPanePosition: (position: ReadingPanePosition) => void;
  setReadFilter: (filter: ReadFilter) => void;
  setEmailListWidth: (width: number) => void;
  setEmailDensity: (density: EmailDensity) => void;
  setAvatarSize: (size: AvatarSize) => void;
  setSwipeAction: (direction: "left" | "right", action: SwipeAction) => void;
  setDefaultReplyMode: (mode: DefaultReplyMode) => void;
  setMarkAsReadBehavior: (behavior: MarkAsReadBehavior) => void;
  setFontScale: (scale: FontScale) => void;
  setColorTheme: (theme: ColorThemeId) => void;
  setSendAndArchive: (enabled: boolean) => void;
  setInboxViewMode: (mode: InboxViewMode) => void;
  toggleTaskSidebar: () => void;
  setTaskSidebarVisible: (visible: boolean) => void;
  /**
   * Opens or closes the assistant from anywhere (command palette, shortcut);
   * on screen behind another panel, it comes to the front instead of closing.
   */
  toggleAssistantPanel: () => void;
  /** Opens the assistant (if it is not open), in front, with the focus in its input. Never closes it. */
  showAssistantPanel: () => void;
  /**
   * A panel's button in the reading pane. `shown` are the panels on screen
   * right now: one that is open behind another comes to the front instead
   * of closing.
   */
  toggleSidePanel: (panel: SidePanelId, shown: readonly SidePanelId[]) => void;
  setAssistantPanelVisible: (visible: boolean) => void;
  /** Hides a panel of the right slot (its own close button). */
  closeSidePanel: (panel: SidePanelId) => void;
  setSidePanelFront: (panel: SidePanelId) => void;
  setSidePanelsShown: (shown: readonly SidePanelId[]) => void;
  /** Puts back the panel that was in front, from its saved setting; anything else is ignored. Writes nothing. */
  restoreSidePanelFront: (saved: string | null) => void;
  setSidebarNavConfig: (config: SidebarNavItem[]) => void;
  restoreSidebarNavConfig: (config: SidebarNavItem[]) => void;
  setReduceMotion: (reduce: boolean) => void;
  setOnline: (online: boolean) => void;
  setPendingOpsCount: (count: number) => void;
  setSyncingFolder: (folder: string | null) => void;
}

/** The setting that remembers which panel was in front. */
export const SIDE_PANEL_FRONT_SETTING = "side_panel_front";

const SIDE_PANEL_SETTING: Record<SidePanelId, string> = {
  assistant: "assistant_panel_visible",
  contact: "contact_sidebar_visible",
  tasks: "task_sidebar_visible",
};

type SidePanelFlags = Pick<
  UIState,
  "assistantPanelVisible" | "contactSidebarVisible" | "taskSidebarVisible" | "sidePanelFront"
>;

function isSidePanelOpen(state: SidePanelFlags, panel: SidePanelId): boolean {
  if (panel === "assistant") return state.assistantPanelVisible;
  return panel === "contact" ? state.contactSidebarVisible : state.taskSidebarVisible;
}

/**
 * The panel in front among the given ones (those that are open and can be
 * shown): the one asked for last, otherwise the first in the slot's order.
 */
export function frontSidePanel(open: readonly SidePanelId[], asked: SidePanelId | null): SidePanelId | null {
  if (asked && open.includes(asked)) return asked;
  return SIDE_PANELS.find((panel) => open.includes(panel)) ?? null;
}

function sidePanelVisibility(panel: SidePanelId, visible: boolean): Partial<SidePanelFlags> {
  if (panel === "assistant") return { assistantPanelVisible: visible };
  return panel === "contact" ? { contactSidebarVisible: visible } : { taskSidebarVisible: visible };
}

/**
 * What a panel's button does: it opens the panel and puts it in front, or
 * closes it. When the caller says which panels are on screen (`shown`), a
 * panel that is open behind another one comes to the front instead:
 * closing it unseen would look like nothing happened.
 */
function toggledSidePanel(
  state: SidePanelFlags & Pick<UIState, "assistantFocusRequest">,
  panel: SidePanelId,
  shown: readonly SidePanelId[] | null,
): Partial<UIState> {
  const open = shown ?? [];
  // Asked for (opened, or brought to the front), the assistant's input takes the focus.
  const asked: Partial<UIState> =
    panel === "assistant"
      ? { sidePanelFront: panel, assistantFocusRequest: state.assistantFocusRequest + 1 }
      : { sidePanelFront: panel };
  const isOpen = isSidePanelOpen(state, panel);
  const toFront = isOpen && open.includes(panel) && frontSidePanel(open, state.sidePanelFront) !== panel;
  if (toFront || !isOpen) setSetting(SIDE_PANEL_FRONT_SETTING, panel).catch(() => {});
  if (toFront) return asked;
  setSetting(SIDE_PANEL_SETTING[panel], String(!isOpen)).catch(() => {});
  return isOpen ? sidePanelVisibility(panel, false) : { ...sidePanelVisibility(panel, true), ...asked };
}

export const useUIStore = create<UIState>((set) => ({
  theme: "system",
  sidebarCollapsed: false,
  contactSidebarVisible: true,
  readingPanePosition: "right",
  readFilter: "all",
  emailListWidth: 320,
  emailDensity: "default",
  avatarSize: "default",
  swipeLeftAction: "archive",
  swipeRightAction: "snooze",
  defaultReplyMode: "reply",
  markAsReadBehavior: "instant",
  fontScale: "default",
  colorTheme: DEFAULT_COLOR_THEME,
  sendAndArchive: false,
  inboxViewMode: "unified",
  taskSidebarVisible: false,
  assistantPanelVisible: false,
  sidePanelFront: null,
  sidePanelsShown: [],
  assistantFocusRequest: 0,
  sidebarNavConfig: null,
  reduceMotion: false,
  isOnline: true,
  pendingOpsCount: 0,
  isSyncingFolder: null,

  setTheme: (theme) => set({ theme }),
  toggleSidebar: () =>
    set((state) => {
      const collapsed = !state.sidebarCollapsed;
      setSetting("sidebar_collapsed", String(collapsed)).catch(() => {});
      return { sidebarCollapsed: collapsed };
    }),
  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  toggleContactSidebar: () => set((state) => toggledSidePanel(state, "contact", null)),
  setContactSidebarVisible: (contactSidebarVisible) => set({ contactSidebarVisible }),
  setReadingPanePosition: (readingPanePosition) => {
    setSetting("reading_pane_position", readingPanePosition).catch(() => {});
    set({ readingPanePosition });
  },
  setReadFilter: (readFilter) => {
    setSetting("read_filter", readFilter).catch(() => {});
    set({ readFilter });
  },
  setEmailListWidth: (emailListWidth) => {
    setSetting("email_list_width", String(emailListWidth)).catch(() => {});
    set({ emailListWidth });
  },
  setEmailDensity: (emailDensity) => {
    setSetting("email_density", emailDensity).catch(() => {});
    set({ emailDensity });
  },
  setAvatarSize: (avatarSize) => {
    setSetting("avatar_size", avatarSize).catch(() => {});
    set({ avatarSize });
  },
  setSwipeAction: (direction, action) => {
    setSetting(`swipe_${direction}_action`, action).catch(() => {});
    set(direction === "left" ? { swipeLeftAction: action } : { swipeRightAction: action });
  },
  setDefaultReplyMode: (defaultReplyMode) => {
    setSetting("default_reply_mode", defaultReplyMode).catch(() => {});
    set({ defaultReplyMode });
  },
  setMarkAsReadBehavior: (markAsReadBehavior) => {
    setSetting("mark_as_read_behavior", markAsReadBehavior).catch(() => {});
    set({ markAsReadBehavior });
  },
  setFontScale: (fontScale) => {
    setSetting("font_size", fontScale).catch(() => {});
    set({ fontScale });
  },
  setColorTheme: (colorTheme) => {
    setSetting("color_theme", colorTheme).catch(() => {});
    set({ colorTheme });
  },
  setSendAndArchive: (sendAndArchive) => {
    setSetting("send_and_archive", String(sendAndArchive)).catch(() => {});
    set({ sendAndArchive });
  },
  setInboxViewMode: (inboxViewMode) => {
    setSetting("inbox_view_mode", inboxViewMode).catch(() => {});
    set({ inboxViewMode });
  },
  toggleTaskSidebar: () => set((state) => toggledSidePanel(state, "tasks", null)),
  setTaskSidebarVisible: (taskSidebarVisible) => set({ taskSidebarVisible }),
  toggleAssistantPanel: () => set((state) => toggledSidePanel(state, "assistant", state.sidePanelsShown)),
  showAssistantPanel: () =>
    set((state) => {
      if (!state.assistantPanelVisible) setSetting(SIDE_PANEL_SETTING.assistant, "true").catch(() => {});
      setSetting(SIDE_PANEL_FRONT_SETTING, "assistant").catch(() => {});
      return {
        assistantPanelVisible: true,
        sidePanelFront: "assistant",
        assistantFocusRequest: state.assistantFocusRequest + 1,
      };
    }),
  toggleSidePanel: (panel, shown) => set((state) => toggledSidePanel(state, panel, shown)),
  setAssistantPanelVisible: (assistantPanelVisible) => set({ assistantPanelVisible }),
  closeSidePanel: (panel) =>
    set((state) => {
      if (!isSidePanelOpen(state, panel)) return state;
      setSetting(SIDE_PANEL_SETTING[panel], "false").catch(() => {});
      return sidePanelVisibility(panel, false);
    }),
  setSidePanelFront: (sidePanelFront) => {
    setSetting(SIDE_PANEL_FRONT_SETTING, sidePanelFront).catch(() => {});
    set({ sidePanelFront });
  },
  restoreSidePanelFront: (saved) => {
    const panel = SIDE_PANELS.find((id) => id === saved);
    if (panel) set({ sidePanelFront: panel });
  },
  setSidePanelsShown: (shown) =>
    set((state) =>
      state.sidePanelsShown.length === shown.length && state.sidePanelsShown.every((panel, i) => panel === shown[i])
        ? state
        : { sidePanelsShown: [...shown] },
    ),
  setSidebarNavConfig: (sidebarNavConfig) => {
    setSetting("sidebar_nav_config", JSON.stringify(sidebarNavConfig)).catch(() => {});
    set({ sidebarNavConfig });
  },
  restoreSidebarNavConfig: (sidebarNavConfig) => set({ sidebarNavConfig }),
  setReduceMotion: (reduceMotion) => {
    setSetting("reduce_motion", String(reduceMotion)).catch(() => {});
    set({ reduceMotion });
  },
  setOnline: (isOnline) => set({ isOnline }),
  setPendingOpsCount: (pendingOpsCount) => set({ pendingOpsCount }),
  setSyncingFolder: (isSyncingFolder) => set({ isSyncingFolder }),
}));
