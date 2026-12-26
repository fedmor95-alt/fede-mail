import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

const { ai } = vi.hoisted(() => ({ ai: { assistant: true } }));

vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: (id: string) => id === "assistant_panel" && ai.assistant }));
vi.mock("@/hooks/useRouteNavigation", () => ({ useActiveLabel: () => "inbox" }));
vi.mock("@/router/navigate", () => ({ navigateToLabel: vi.fn(), navigateBack: vi.fn(), getSelectedThreadId: () => null }));
vi.mock("@/services/gmail/tokenManager", () => ({ getGmailClient: vi.fn() }));
vi.mock("@/services/db/templates", () => ({ getTemplatesForAccount: vi.fn(async () => []) }));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(async () => null), setSetting: vi.fn(async () => {}) }));
vi.mock("@/utils/platform", () => ({ isMac: () => false }));

import { getDefaultKeyMap } from "@/constants/shortcuts";
import { useShortcutStore } from "@/stores/shortcutStore";
import { useUIStore } from "@/stores/uiStore";
import { CommandPalette } from "./CommandPalette";

const onClose = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  ai.assistant = true;
  useUIStore.setState({ readingPanePosition: "right" });
  useShortcutStore.setState({ keyMap: getDefaultKeyMap() });
});

describe("the assistant in the command palette", () => {
  it("is listed as «Assistente» with its shortcut, next to the other AI command", () => {
    render(<CommandPalette isOpen onClose={onClose} />);
    const entry = screen.getByRole("button", { name: /^Assistente/ });
    expect(within(entry).getByText("Assistente")).toBeInTheDocument();
    expect(within(entry).getByText("Ctrl+Shift+Y")).toBeInTheDocument();
    // Ask Inbox is still there, as it was.
    expect(screen.getByRole("button", { name: /Chiedi all'AI sulla tua posta/ })).toBeInTheDocument();
  });

  it("shows the shortcut the user has now, not only the one the app starts with", () => {
    useShortcutStore.setState({ keyMap: { ...getDefaultKeyMap(), "app.toggleAssistant": "Ctrl+Shift+U" } });
    render(<CommandPalette isOpen onClose={onClose} />);
    const entry = screen.getByRole("button", { name: /^Assistente/ });
    expect(within(entry).getByText("Ctrl+Shift+U")).toBeInTheDocument();
    expect(within(entry).queryByText("Ctrl+Shift+Y")).toBeNull();
  });

  it("closes the palette and asks for the assistant", () => {
    const listener = vi.fn();
    window.addEventListener("velo-toggle-assistant", listener);
    render(<CommandPalette isOpen onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: /^Assistente/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener("velo-toggle-assistant", listener);
  });

  it("is found by typing its name", () => {
    render(<CommandPalette isOpen onClose={onClose} />);
    fireEvent.change(screen.getByPlaceholderText("Digita un comando..."), { target: { value: "assist" } });
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /^Assistente/ })).toBeInTheDocument();
  });

  it("is not offered while the reading pane is hidden: it would have no place", () => {
    useUIStore.setState({ readingPanePosition: "hidden" });
    render(<CommandPalette isOpen onClose={onClose} />);
    expect(screen.queryByRole("button", { name: /^Assistente/ })).toBeNull();
  });

  it("is not offered when the assistant cannot be used", () => {
    ai.assistant = false;
    render(<CommandPalette isOpen onClose={onClose} />);
    expect(screen.queryByRole("button", { name: /^Assistente/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Chiedi all'AI sulla tua posta/ })).toBeInTheDocument();
  });
});
