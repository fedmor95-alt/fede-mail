import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const { translationUsable } = vi.hoisted(() => ({ translationUsable: { value: true } }));

// The same answer every message of the window gets: asked once, not once more for the menu.
vi.mock("@/hooks/translationShared", () => ({
  useTranslationUsable: () => translationUsable.value,
}));

import { ContextMenuPortal } from "./ContextMenuPortal";
import { useContextMenuStore } from "@/stores/contextMenuStore";
import { TRANSLATE_MESSAGE_EVENT } from "@/hooks/useMessageTranslation";

function openMessageMenu() {
  useContextMenuStore.getState().openMenu("message", { x: 10, y: 10 }, {
    messageId: "m1",
    threadId: "t1",
    accountId: "a1",
    fromAddress: "bob@example.com",
    fromName: "Bob",
    replyTo: null,
    toAddresses: "alice@example.com",
    ccAddresses: null,
    subject: "Hello",
    date: 1_700_000_000_000,
    bodyHtml: "<p>Hello</p>",
    bodyText: "Hello",
  });
}

beforeEach(() => {
  translationUsable.value = true;
  useContextMenuStore.getState().closeMenu();
});

describe("ContextMenuPortal: message menu", () => {
  it("asks the message to translate itself", () => {
    const heard: unknown[] = [];
    const listener = (event: Event) => heard.push((event as CustomEvent).detail);
    window.addEventListener(TRANSLATE_MESSAGE_EVENT, listener);
    openMessageMenu();
    render(<ContextMenuPortal />);

    fireEvent.click(screen.getByRole("menuitem", { name: "Traduci messaggio" }));

    window.removeEventListener(TRANSLATE_MESSAGE_EVENT, listener);
    expect(heard).toEqual([{ messageId: "m1", accountId: "a1" }]);
  });

  it("has no translation entry while the feature is off", () => {
    translationUsable.value = false;
    openMessageMenu();
    render(<ContextMenuPortal />);

    expect(screen.getByRole("menuitem", { name: "Copia testo del messaggio" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Traduci messaggio" })).not.toBeInTheDocument();
  });
});
