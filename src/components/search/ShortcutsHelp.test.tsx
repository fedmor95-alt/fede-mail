import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { getDefaultKeyMap } from "@/constants/shortcuts";
import { useShortcutStore } from "@/stores/shortcutStore";
import { ShortcutsHelp } from "./ShortcutsHelp";

/** The row of the help that describes a shortcut. */
function row(desc: string): HTMLElement {
  const label = screen.getByText(desc);
  if (!label.parentElement) throw new Error(`"${desc}" has no row`);
  return label.parentElement;
}

beforeEach(() => {
  useShortcutStore.setState({ keyMap: getDefaultKeyMap() });
});

describe("ShortcutsHelp", () => {
  it("lists the assistant and writing with AI with their keys", () => {
    render(<ShortcutsHelp isOpen onClose={() => {}} />);

    expect(within(row("Mostra/nascondi l'assistente")).getByText("Ctrl+Shift+Y")).toBeInTheDocument();
    expect(screen.getByText("Mentre scrivi")).toBeInTheDocument();
    expect(within(row("Scrivi con l'AI")).getByText("Ctrl+H")).toBeInTheDocument();
  });

  it("shows the keys the user chose for a shortcut that can be changed", () => {
    useShortcutStore.setState({ keyMap: { ...getDefaultKeyMap(), "app.toggleAssistant": "Ctrl+Shift+U" } });
    render(<ShortcutsHelp isOpen onClose={() => {}} />);

    expect(within(row("Mostra/nascondi l'assistente")).getByText("Ctrl+Shift+U")).toBeInTheDocument();
  });
});
