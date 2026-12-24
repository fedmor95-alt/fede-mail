import type { Editor } from "@tiptap/core";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { feature } = vi.hoisted(() => ({ feature: { usable: true } }));
vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: () => feature.usable }));

import { createMockDbMessage } from "@/test/mocks";
import type { AiWritingServices } from "./engine";
import { createTestEditor, replyQuote, selectText } from "./testEditor";
import { useAiWriting, type AiWritingOptions } from "./useAiWriting";

const ENGLISH =
  "Hello Federico, thank you for your message. Could you please send me the updated quotation for the ten units we discussed last week? We would like to place the order before the end of the month.";
const ITALIAN =
  "Buongiorno Anna, grazie per il messaggio. Le mando in allegato il preventivo aggiornato per i dieci pezzi di cui abbiamo parlato la settimana scorsa, così potete fare l'ordine entro fine mese.";

const received = [
  createMockDbMessage({ id: "m1", from_address: "anna@example.com", subject: "Quotation", body_text: ENGLISH }),
];

interface Pending {
  args: unknown[];
  options: { signal?: AbortSignal; onDelta?: (text: string) => void };
  resolve: (text: string) => void;
}

let editor: Editor;
let calls: Pending[];
let services: Partial<AiWritingServices>;
let loadThread: ReturnType<typeof vi.fn>;

function pendingCall() {
  return vi.fn((...args: unknown[]) => {
    return new Promise<string>((resolve) => {
      calls.push({ args, options: (args[args.length - 1] ?? {}) as Pending["options"], resolve });
    });
  });
}

function mount(content: string, options: Partial<AiWritingOptions> = {}) {
  editor = createTestEditor(content);
  const initialProps: AiWritingOptions = { mode: "new", accountId: "acc-1", thread: null, services, ...options };
  return renderHook((props: AiWritingOptions) => useAiWriting(editor, props), { initialProps });
}

beforeAll(() => {
  // jsdom lays nothing out: the editor asks where its text is once it has the focus.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

beforeEach(() => {
  feature.usable = true;
  calls = [];
  loadThread = vi.fn(async () => received);
  services = {
    rewrite: pendingCall() as unknown as AiWritingServices["rewrite"],
    translate: pendingCall() as unknown as AiWritingServices["translate"],
    draft: pendingCall() as unknown as AiWritingServices["draft"],
    loadThread: loadThread as unknown as AiWritingServices["loadThread"],
    writingStyle: vi.fn(async () => null),
    prepareWritingStyle: vi.fn(async () => undefined),
  };
});

afterEach(() => {
  editor?.destroy();
  document.body.innerHTML = "";
});

describe("useAiWriting", () => {
  it("is available when the feature can be used, and not otherwise", async () => {
    const { result, rerender } = mount("<p>ciao</p>");
    await waitFor(() => expect(result.current.available).toBe(true));
    expect(result.current.bar).toBeInstanceOf(HTMLElement);

    feature.usable = false;
    rerender({ mode: "new", accountId: "acc-1", thread: null, services });

    expect(result.current.available).toBe(false);
    act(() => result.current.run({ kind: "rewrite", action: "improve", scope: "own" }));
    expect(calls).toHaveLength(0);
  });

  it("knows whether the user has written anything, the quoted message apart", async () => {
    const { result } = mount(replyQuote());
    await waitFor(() => expect(result.current.available).toBe(true));
    expect(result.current.hasOwnText).toBe(false);

    act(() => {
      editor.commands.insertContentAt(1, "Va bene");
    });
    expect(result.current.hasOwnText).toBe(true);

    act(() => {
      editor.commands.setContent(replyQuote());
    });
    expect(result.current.hasOwnText).toBe(false);
  });

  it("opens the row from the shortcut inside the editor, only when the feature can be used", async () => {
    const { result, rerender } = mount("<p>ciao</p>");
    await waitFor(() => expect(result.current.available).toBe(true));

    let handled: boolean | undefined;
    act(() => {
      handled = editor.storage.aiWriting.onShortcut?.();
    });
    expect(handled).toBe(true);
    expect(result.current.rowOpen).toBe(true);

    act(() => result.current.closeRow());
    feature.usable = false;
    rerender({ mode: "new", accountId: "acc-1", thread: null, services });
    act(() => {
      handled = editor.storage.aiWriting.onShortcut?.();
    });

    // The key is left to whatever else wants it.
    expect(handled).toBe(false);
    expect(result.current.rowOpen).toBe(false);
  });

  it("closes the row when a job starts and follows the job", async () => {
    const { result } = mount("<p>uno due tre quattro cinque</p>");
    await waitFor(() => expect(result.current.available).toBe(true));
    act(() => result.current.openRow());

    expect(editor.view.hasFocus()).toBe(false);

    act(() => result.current.run({ kind: "rewrite", action: "improve", scope: "own" }));

    expect(result.current.rowOpen).toBe(false);
    expect(result.current.busy).toBe(true);
    // Asked from outside the text, the keyboard is back in it.
    expect(editor.view.hasFocus()).toBe(true);
    expect(result.current.state.phase).toBe("working");

    await act(async () => {
      calls[0]!.resolve("Uno, due, tre, quattro e cinque.");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.busy).toBe(false);
    expect(result.current.state.phase).toBe("review");
    expect(editor.getHTML()).toBe("<p>Uno, due, tre, quattro e cinque.</p>");

    act(() => result.current.discard());
    expect(editor.getHTML()).toBe("<p>uno due tre quattro cinque</p>");
    expect(result.current.state.phase).toBe("idle");
  });

  it("stops the job on Escape, puts the text back and keeps the key to itself", async () => {
    const { result } = mount("<p>uno due tre quattro cinque</p>");
    await waitFor(() => expect(result.current.available).toBe(true));
    const elsewhere = vi.fn();
    window.addEventListener("keydown", elsewhere);
    selectText(editor, "due tre quattro");

    act(() => result.current.run({ kind: "rewrite", action: "improve", scope: "selection" }));
    await act(async () => {
      calls[0]!.options.onDelta?.("DUE");
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    expect(editor.getHTML()).toBe("<p>uno DUE cinque</p>");

    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      editor.view.dom.dispatchEvent(escape);
    });

    expect(editor.getHTML()).toBe("<p>uno due tre quattro cinque</p>");
    expect(result.current.state.phase).toBe("idle");
    expect(calls[0]!.options.signal?.aborted).toBe(true);
    // What closes the composer, or empties the reply box, never hears of it.
    expect(elsewhere).not.toHaveBeenCalled();
    expect(escape.defaultPrevented).toBe(true);

    // With no job writing, Escape is everybody's again.
    act(() => {
      editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(elsewhere).toHaveBeenCalledTimes(1);
    window.removeEventListener("keydown", elsewhere);
  });

  it("gives the editor up, job included, while something else has taken it", async () => {
    const { result, rerender } = mount("<p>uno due tre quattro cinque</p>");
    await waitFor(() => expect(result.current.available).toBe(true));
    act(() => result.current.run({ kind: "rewrite", action: "improve", scope: "own" }));
    await act(async () => {
      calls[0]!.options.onDelta?.("UNO");
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    expect(editor.getHTML()).toBe("<p>UNO</p>");

    rerender({ mode: "new", accountId: "acc-1", thread: null, services, enabled: false });

    expect(result.current.available).toBe(false);
    expect(result.current.state.phase).toBe("idle");
    expect(editor.getHTML()).toBe("<p>uno due tre quattro cinque</p>");
  });

  it("puts the original back when the editor's owner goes away mid-job", async () => {
    const { result, unmount } = mount("<p>uno due tre quattro cinque</p>");
    await waitFor(() => expect(result.current.available).toBe(true));
    act(() => result.current.run({ kind: "rewrite", action: "improve", scope: "own" }));
    await act(async () => {
      calls[0]!.options.onDelta?.("UNO");
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });

    unmount();

    expect(calls[0]!.options.signal?.aborted).toBe(true);
    expect(editor.getHTML()).toBe("<p>uno due tre quattro cinque</p>");
    expect(editor.storage.aiWriting.bar).toBeNull();
    expect(editor.storage.aiWriting.onShortcut).toBeNull();
  });
});

describe("«Traduci la risposta in …»", () => {
  const reply: Partial<AiWritingOptions> = {
    mode: "reply",
    thread: { accountId: "acc-1", threadId: "t-1" },
    ownAddresses: ["io@example.com"],
  };

  it("is offered when the reply is written in another language than the last message received", async () => {
    const { result } = mount(`<p>${ITALIAN}</p>${replyQuote()}`, reply);

    await waitFor(() => expect(result.current.translateOffer).toBe("en"), { timeout: 3000 });
    expect(loadThread).toHaveBeenCalledWith("acc-1", "t-1");
  });

  it("translates the user's own text when accepted, and is not offered meanwhile", async () => {
    const { result } = mount(`<p>${ITALIAN}</p>${replyQuote()}`, reply);
    await waitFor(() => expect(result.current.translateOffer).toBe("en"), { timeout: 3000 });

    act(() => result.current.acceptTranslateOffer());

    expect(result.current.translateOffer).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args.slice(0, 2)).toEqual([ITALIAN, "en"]);
    expect(result.current.state.request).toEqual({ kind: "translate", lang: "en", scope: "own" });

    await act(async () => {
      calls[0]!.resolve(ENGLISH);
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => result.current.keep());

    // The quoted message is where it was; the reply is now in their language: nothing more to offer.
    expect(editor.getHTML()).toContain("Ciao, ci vediamo lunedì?");
    expect(editor.state.doc.firstChild?.textContent).toBe(ENGLISH);
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(result.current.translateOffer).toBeNull();
  });

  it("is not offered when the reply is in the same language", async () => {
    const { result } = mount(`<p>${ENGLISH}</p>`, reply);
    await waitFor(() => expect(result.current.available).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 900));

    expect(result.current.translateOffer).toBeNull();
  });

  it("is not offered on a reply too short to tell, without even reading the conversation", async () => {
    const { result } = mount("<p>Ok, grazie</p>", reply);
    await waitFor(() => expect(result.current.available).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 900));

    expect(result.current.translateOffer).toBeNull();
    expect(loadThread).not.toHaveBeenCalled();
  });

  it("is not offered on a new message or a forward", async () => {
    const fresh = mount(`<p>${ITALIAN}</p>`, { ...reply, mode: "new" });
    await waitFor(() => expect(fresh.result.current.available).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(fresh.result.current.translateOffer).toBeNull();
    fresh.unmount();
    editor.destroy();

    const forward = mount(`<p>${ITALIAN}</p>`, { ...reply, mode: "forward" });
    await waitFor(() => expect(forward.result.current.available).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(forward.result.current.translateOffer).toBeNull();
    expect(loadThread).not.toHaveBeenCalled();
  });

  it("is not offered when the feature cannot be used", async () => {
    feature.usable = false;
    const { result } = mount(`<p>${ITALIAN}</p>`, reply);
    await new Promise((resolve) => setTimeout(resolve, 900));

    expect(result.current.translateOffer).toBeNull();
    expect(loadThread).not.toHaveBeenCalled();
  });

  it("appears once the user has written enough, and goes when the text does", async () => {
    const { result } = mount(replyQuote(), { ...reply, messages: received });
    await waitFor(() => expect(result.current.available).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(result.current.translateOffer).toBeNull();

    act(() => {
      editor.commands.insertContentAt(1, ITALIAN);
    });
    await waitFor(() => expect(result.current.translateOffer).toBe("en"), { timeout: 3000 });
    // The messages were handed over: nothing was read from the database.
    expect(loadThread).not.toHaveBeenCalled();

    act(() => {
      editor.commands.setContent(replyQuote());
    });
    await waitFor(() => expect(result.current.translateOffer).toBeNull(), { timeout: 3000 });
  });

  it("stays away once dismissed", async () => {
    const { result } = mount(`<p>${ITALIAN}</p>`, reply);
    await waitFor(() => expect(result.current.translateOffer).toBe("en"), { timeout: 3000 });

    act(() => result.current.dismissTranslateOffer());
    expect(result.current.translateOffer).toBeNull();

    act(() => {
      editor.commands.insertContentAt(1, "Ancora: ");
    });
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(result.current.translateOffer).toBeNull();
  });
});
