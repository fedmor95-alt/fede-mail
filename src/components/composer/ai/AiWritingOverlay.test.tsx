import type { Editor } from "@tiptap/core";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setAiRange } from "./aiWritingExtension";
import { AiWritingOverlay, isRewritableSelection } from "./AiWritingOverlay";
import type { AiWritingState } from "./engine";
import { createTestEditor, replyQuote, selectText } from "./testEditor";
import type { AiWriting } from "./useAiWriting";

const IDLE: AiWritingState = { phase: "idle", request: null, waiting: false, restarted: false, error: null, note: null };

let editor: Editor;
let bar: HTMLElement;

function fakeAi(overrides: Partial<AiWriting> = {}): AiWriting {
  return {
    available: true,
    state: IDLE,
    busy: false,
    hasOwnText: true,
    mode: "new",
    replying: false,
    rowOpen: false,
    openRow: vi.fn(),
    closeRow: vi.fn(),
    toggleRow: vi.fn(),
    run: vi.fn(),
    keep: vi.fn(),
    discard: vi.fn(),
    retry: vi.fn(),
    stop: vi.fn(),
    settle: vi.fn(),
    translateOffer: null,
    acceptTranslateOffer: vi.fn(),
    dismissTranslateOffer: vi.fn(),
    bar,
    ...overrides,
  };
}

/** Selects text with the editor focused, as a user dragging over it does. */
function selectFocused(first: string, last?: string) {
  act(() => {
    editor.view.dom.focus();
    selectText(editor, first, last);
  });
}

/**
 * jsdom lays nothing out, so a small layout is made up here: a window of
 * 1000 x 800, the text in a scrolling area that starts at 95 (the toolbar is
 * above it), the selected words on its first line, the bar 300 x 36.
 */
const SCROLL_TOP = 95;
const LINE = { left: 50, top: 100, width: 200, height: 18 };
const BAR = { width: 300, height: 36 };

function rectOf(element: Element): DOMRect {
  if (element instanceof HTMLElement && element.style.width === "max-content") return new DOMRect(0, 0, BAR.width, BAR.height);
  if (element.querySelector(":scope > .ProseMirror")) return new DOMRect(0, SCROLL_TOP, 600, 300);
  return new DOMRect(0, 0, 1000, 800);
}

beforeAll(() => {
  const line = () => new DOMRect(LINE.left, LINE.top, LINE.width, LINE.height);
  Range.prototype.getClientRects = () => [line()] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = line;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return rectOf(this);
  });
  for (const [name, side] of [
    ["clientWidth", "width"],
    ["clientHeight", "height"],
    ["offsetWidth", "width"],
    ["offsetHeight", "height"],
  ] as const) {
    vi.spyOn(HTMLElement.prototype, name, "get").mockImplementation(function (this: HTMLElement) {
      return rectOf(this)[side];
    });
  }
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  bar = document.createElement("div");
  document.body.appendChild(bar);
});

afterEach(() => {
  editor?.destroy();
  document.body.innerHTML = "";
});

describe("isRewritableSelection", () => {
  it("wants a dozen characters of the user's own text", () => {
    editor = createTestEditor(`<p>Va bene lunedì alle dieci in ufficio.</p>${replyQuote()}`);

    expect(isRewritableSelection(editor)).toBe(false);

    selectText(editor, "Va bene");
    expect(isRewritableSelection(editor)).toBe(false);

    selectText(editor, "Va bene lunedì");
    expect(isRewritableSelection(editor)).toBe(true);
  });

  it("refuses the quoted message, and a selection that reaches into it", () => {
    editor = createTestEditor(`<p>Va bene lunedì alle dieci in ufficio.</p>${replyQuote()}`);

    selectText(editor, "Ciao, ci vediamo lunedì?");
    expect(isRewritableSelection(editor)).toBe(false);

    selectText(editor, "Va bene lunedì", "Ciao, ci vediamo");
    expect(isRewritableSelection(editor)).toBe(false);
  });

  it("refuses while a job is writing", () => {
    editor = createTestEditor("<p>Va bene lunedì alle dieci in ufficio.</p>");
    selectText(editor, "Va bene lunedì");
    editor.view.dispatch(setAiRange(editor.state.tr, { from: 1, to: 8, phase: "working" }));

    expect(isRewritableSelection(editor)).toBe(false);
  });

  it("accepts a new selection while text already written waits for «Tieni», or a notice is open", () => {
    editor = createTestEditor("<p>Va bene lunedì alle dieci in ufficio.</p><p>Porto io i documenti firmati.</p>");
    selectText(editor, "Porto io i documenti");

    editor.view.dispatch(setAiRange(editor.state.tr, { from: 1, to: 8, phase: "review" }));
    expect(isRewritableSelection(editor)).toBe(true);

    editor.view.dispatch(setAiRange(editor.state.tr, { from: 1, to: 1, phase: "error" }));
    expect(isRewritableSelection(editor)).toBe(true);
  });

  it("accepts text written under the quoted message, which is the user's too", () => {
    editor = createTestEditor(`<p>Rispondo qui sopra.</p>${replyQuote()}<p>E aggiungo una riga qui sotto.</p>`);

    selectText(editor, "E aggiungo una riga");
    expect(isRewritableSelection(editor)).toBe(true);
  });
});

describe("the bar on the selection", () => {
  it("appears on a selection of the user's text, with every action", async () => {
    editor = createTestEditor("<p>Va bene lunedì alle dieci in ufficio.</p>");
    const ai = fakeAi();
    render(<AiWritingOverlay ai={ai} editor={editor} />);
    expect(screen.queryByTestId("ai-selection-bar")).toBeNull();

    selectFocused("Va bene lunedì alle dieci");

    const shown = await screen.findByTestId("ai-selection-bar");
    const labels = Array.from(shown.querySelectorAll("button")).map((button) => button.textContent?.trim());
    expect(labels).toEqual(["Migliora", "Accorcia", "Più formale", "Più cordiale", "Correggi", "Traduci", "Chiedi…"]);

    fireEvent.click(screen.getByRole("button", { name: "Più formale" }));
    expect(ai.run).toHaveBeenCalledWith({ kind: "rewrite", action: "formal", scope: "selection" });
  });

  // Inside the scrolling text it had no room above the first line and covered the one below.
  it("floats over the page, where the scrolling text cannot cut it, and leaves nothing behind", async () => {
    editor = createTestEditor("<p>Va bene lunedì alle dieci in ufficio.</p>");
    editor.view.dom.parentElement!.style.overflowY = "auto";
    const { unmount } = render(<AiWritingOverlay ai={fakeAi()} editor={editor} />);
    const before = document.body.childElementCount;
    selectFocused("Va bene lunedì alle dieci");
    const shown = await screen.findByTestId("ai-selection-bar");

    expect(editor.view.dom.parentElement?.contains(shown)).toBe(false);
    const placed = shown.parentElement!;
    expect(placed.style.position).toBe("fixed");
    // Above the selected line, over the toolbar: the next line stays readable.
    await waitFor(() => expect(placed.style.top).toBe(`${LINE.top - BAR.height - 8}px`));
    // Alone in its layer: the focus moving to any other field must hide it.
    expect(placed.parentElement?.childElementCount).toBe(1);
    expect(placed.parentElement?.parentElement).toBe(document.body);

    unmount();
    expect(document.body.childElementCount).toBeLessThan(before);
    expect(screen.queryByTestId("ai-selection-bar")).toBeNull();
  });

  it("goes away when another field takes the focus", async () => {
    editor = createTestEditor("<p>Va bene lunedì alle dieci in ufficio.</p>");
    render(
      <>
        <input aria-label="Oggetto" />
        <AiWritingOverlay ai={fakeAi()} editor={editor} />
      </>,
    );
    selectFocused("Va bene lunedì alle dieci");
    await screen.findByTestId("ai-selection-bar");

    act(() => screen.getByLabelText("Oggetto").focus());

    await waitFor(() => expect(screen.queryByTestId("ai-selection-bar")).toBeNull());
  });

  it("stays away from a short selection and from the quoted message", async () => {
    editor = createTestEditor(`<p>Va bene lunedì alle dieci in ufficio.</p>${replyQuote()}`);
    render(<AiWritingOverlay ai={fakeAi()} editor={editor} />);

    selectFocused("Va bene");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(screen.queryByTestId("ai-selection-bar")).toBeNull();

    selectFocused("Ciao, ci vediamo lunedì?");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(screen.queryByTestId("ai-selection-bar")).toBeNull();
  });

  it("goes away when the selection does", async () => {
    editor = createTestEditor("<p>Va bene lunedì alle dieci in ufficio.</p>");
    render(<AiWritingOverlay ai={fakeAi()} editor={editor} />);
    selectFocused("Va bene lunedì alle dieci");
    await screen.findByTestId("ai-selection-bar");

    act(() => {
      editor.commands.setTextSelection(3);
    });

    await waitFor(() => expect(screen.queryByTestId("ai-selection-bar")).toBeNull());
  });

  it("asks how to change the text with «Chiedi…»", async () => {
    editor = createTestEditor("<p>Va bene lunedì alle dieci in ufficio.</p>");
    const ai = fakeAi();
    render(<AiWritingOverlay ai={ai} editor={editor} />);
    selectFocused("Va bene lunedì alle dieci");
    await screen.findByTestId("ai-selection-bar");

    fireEvent.click(screen.getByRole("button", { name: "Chiedi…" }));
    const input = screen.getByPlaceholderText("Come vuoi cambiarlo?");
    expect(screen.getByRole("button", { name: "Applica" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "  dagli del lei  " } });
    fireEvent.submit(input.closest("form")!);

    expect(ai.run).toHaveBeenCalledWith({
      kind: "rewrite",
      action: "custom",
      instruction: "dagli del lei",
      scope: "selection",
    });
  });

  it("closes «Chiedi…» with Escape without letting the key go any further", async () => {
    editor = createTestEditor("<p>Va bene lunedì alle dieci in ufficio.</p>");
    const ai = fakeAi();
    const onWindowKey = vi.fn();
    window.addEventListener("keydown", onWindowKey);
    render(<AiWritingOverlay ai={ai} editor={editor} />);
    selectFocused("Va bene lunedì alle dieci");
    await screen.findByTestId("ai-selection-bar");
    fireEvent.click(screen.getByRole("button", { name: "Chiedi…" }));

    fireEvent.keyDown(screen.getByPlaceholderText("Come vuoi cambiarlo?"), { key: "Escape" });

    expect(screen.queryByPlaceholderText("Come vuoi cambiarlo?")).toBeNull();
    expect(screen.getByRole("button", { name: "Migliora" })).toBeInTheDocument();
    expect(onWindowKey).not.toHaveBeenCalled();
    expect(ai.run).not.toHaveBeenCalled();
    window.removeEventListener("keydown", onWindowKey);
  });

  it("offers the languages under «Traduci»", async () => {
    editor = createTestEditor("<p>Va bene lunedì alle dieci in ufficio.</p>");
    const ai = fakeAi();
    render(<AiWritingOverlay ai={ai} editor={editor} />);
    selectFocused("Va bene lunedì alle dieci");
    await screen.findByTestId("ai-selection-bar");

    fireEvent.click(screen.getByRole("button", { name: /Traduci/ }));
    for (const name of ["Italiano", "Inglese", "Francese", "Tedesco", "Spagnolo", "Portoghese"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("button", { name: "Inglese" }));

    expect(ai.run).toHaveBeenCalledWith({ kind: "translate", lang: "en", scope: "selection" });
  });

  it("is not there at all when the feature cannot be used", async () => {
    editor = createTestEditor("<p>Va bene lunedì alle dieci in ufficio.</p>");
    render(<AiWritingOverlay ai={fakeAi({ available: false })} editor={editor} />);

    selectFocused("Va bene lunedì alle dieci");
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(screen.queryByTestId("ai-selection-bar")).toBeNull();
  });
});

describe("«Aiutami a scrivere»", () => {
  it("is offered on a message with nothing of the user's, and opens the row", () => {
    editor = createTestEditor(replyQuote());
    const ai = fakeAi({ hasOwnText: false });
    render(<AiWritingOverlay ai={ai} editor={editor} />);

    fireEvent.click(screen.getByRole("button", { name: /Aiutami a scrivere/ }));

    expect(ai.openRow).toHaveBeenCalledTimes(1);
  });

  it("is not offered once the user has written, while the row is open, or while a job is on", () => {
    editor = createTestEditor("<p>ciao</p>");
    const hint = () => screen.queryByRole("button", { name: /Aiutami a scrivere/ });

    const { rerender } = render(<AiWritingOverlay ai={fakeAi({ hasOwnText: true })} editor={editor} />);
    expect(hint()).toBeNull();

    rerender(<AiWritingOverlay ai={fakeAi({ hasOwnText: false, rowOpen: true })} editor={editor} />);
    expect(hint()).toBeNull();

    rerender(
      <AiWritingOverlay
        ai={fakeAi({ hasOwnText: false, busy: true, state: { ...IDLE, phase: "working", waiting: true } })}
        editor={editor}
      />,
    );
    expect(hint()).toBeNull();

    rerender(<AiWritingOverlay ai={fakeAi({ hasOwnText: false, available: false })} editor={editor} />);
    expect(hint()).toBeNull();

    rerender(<AiWritingOverlay ai={fakeAi({ hasOwnText: false })} editor={editor} />);
    expect(hint()).not.toBeNull();
  });
});

describe("the bar under the text", () => {
  const request = { kind: "rewrite", action: "improve", scope: "selection" } as const;

  it("is not drawn when nothing is going on", () => {
    editor = createTestEditor("<p>ciao</p>");
    render(<AiWritingOverlay ai={fakeAi()} editor={editor} />);

    expect(bar.childElementCount).toBe(0);
  });

  it("while the text arrives, lets the user stop it and nothing else", () => {
    editor = createTestEditor("<p>ciao</p>");
    const ai = fakeAi({ busy: true, state: { ...IDLE, phase: "working", request, waiting: true } });
    render(<AiWritingOverlay ai={ai} editor={editor} />);

    expect(bar.textContent).toContain("AI");
    expect(bar.querySelector("[title=\"Generato dall'AI: può contenere errori\"]")).not.toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Sto pensando…");
    expect(screen.getByRole("button", { name: "Tieni" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Riprova" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Annulla" }));

    expect(ai.stop).toHaveBeenCalledTimes(1);
    expect(ai.discard).not.toHaveBeenCalled();
  });

  it("says what it is doing", () => {
    editor = createTestEditor("<p>ciao</p>");
    const working = (state: Partial<AiWritingState>) =>
      fakeAi({ busy: true, state: { ...IDLE, phase: "working", request, ...state } });
    const { rerender } = render(<AiWritingOverlay ai={working({ waiting: false })} editor={editor} />);
    expect(screen.getByRole("status")).toHaveTextContent("Sto scrivendo…");

    rerender(<AiWritingOverlay ai={working({ waiting: true, restarted: true })} editor={editor} />);
    expect(screen.getByRole("status")).toHaveTextContent("Riprovo con un altro modello…");

    rerender(
      <AiWritingOverlay
        ai={working({ waiting: true, request: { kind: "translate", lang: "en", scope: "own" } })}
        editor={editor}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Traduco…");
  });

  it("once the text is written, offers Tieni, Annulla and Riprova with the AI mark", () => {
    editor = createTestEditor("<p>ciao</p>");
    const ai = fakeAi({
      state: { ...IDLE, phase: "review", request, note: "La formattazione del testo originale non è stata mantenuta." },
    });
    render(<AiWritingOverlay ai={ai} editor={editor} />);

    expect(bar.querySelector("[title=\"Generato dall'AI: può contenere errori\"]")).not.toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(bar.textContent).toContain("La formattazione del testo originale non è stata mantenuta.");

    fireEvent.click(screen.getByRole("button", { name: "Tieni" }));
    expect(ai.keep).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Annulla" }));
    expect(ai.discard).toHaveBeenCalledTimes(1);
    expect(ai.stop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Riprova" }));
    expect(ai.retry).toHaveBeenCalledTimes(1);
  });

  it("after a failure, shows the sentence with Riprova", () => {
    editor = createTestEditor("<p>ciao</p>");
    const ai = fakeAi({
      state: { ...IDLE, phase: "error", request, error: "Troppe richieste in poco tempo. Riprova tra un minuto." },
    });
    render(<AiWritingOverlay ai={ai} editor={editor} />);

    expect(screen.getByRole("alert")).toHaveTextContent("Troppe richieste in poco tempo. Riprova tra un minuto.");
    fireEvent.click(screen.getByRole("button", { name: "Riprova" }));
    expect(ai.retry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Chiudi" }));
    expect(ai.keep).toHaveBeenCalledTimes(1);
  });

  it("offers no Riprova when there was nothing to do again", () => {
    editor = createTestEditor("<p>ciao</p>");
    const ai = fakeAi({ state: { ...IDLE, phase: "error", error: "Non c'è testo tuo su cui lavorare." } });
    render(<AiWritingOverlay ai={ai} editor={editor} />);

    expect(screen.getByRole("alert")).toHaveTextContent("Non c'è testo tuo su cui lavorare.");
    expect(screen.queryByRole("button", { name: "Riprova" })).toBeNull();
  });
});
