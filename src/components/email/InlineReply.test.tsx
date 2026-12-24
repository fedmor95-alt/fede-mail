import type { Editor } from "@tiptap/core";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The reply box under a conversation with its real editor and the real AI
 * engine; only the model calls, the database and the mail provider are replaced.
 */

const { writing, autoDraft, sendEmail } = vi.hoisted(() => ({
  writing: {
    rewriteText: vi.fn(),
    draftMessage: vi.fn(),
    translateWriting: vi.fn(),
    getWritingStyleForDraft: vi.fn(),
    prepareWritingStyle: vi.fn(),
  },
  autoDraft: { isAutoDraftEnabled: vi.fn(), generateAutoDraft: vi.fn(), regenerateAutoDraft: vi.fn() },
  sendEmail: vi.fn(),
}));

vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: () => true }));
vi.mock("@/services/ai/inlineWriting", () => writing);
vi.mock("@/services/ai/writingStyleService", () => autoDraft);
vi.mock("@/services/emailActions", () => ({ sendEmail, archiveThread: vi.fn() }));
vi.mock("@/services/db/contacts", () => ({ upsertContact: vi.fn() }));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn().mockResolvedValue("0"),
  setSetting: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/db/signatures", () => ({ getDefaultSignature: vi.fn().mockResolvedValue(null) }));

import { createMockDbMessage } from "@/test/mocks";
import { useAccountStore } from "@/stores/accountStore";
import type { Thread } from "@/stores/threadStore";
import { InlineReply } from "./InlineReply";

const ENGLISH =
  "Hello Federico, thank you for your message. Could you please send me the updated quotation for the ten units we discussed last week? We would like to place the order before the end of the month.";
const ITALIAN =
  "Buongiorno Anna, grazie per il messaggio. Le mando in allegato il preventivo aggiornato per i dieci pezzi di cui abbiamo parlato la settimana scorsa, così potete fare l'ordine entro fine mese.";

const account = { id: "acc-1", email: "io@example.com", displayName: "Federico", avatarUrl: null, isActive: true };
const thread = { id: "t-1", accountId: "acc-1", subject: "Quotation" } as Thread;
const messages = [
  createMockDbMessage({
    id: "m1",
    account_id: "acc-1",
    thread_id: "t-1",
    from_address: "anna@example.com",
    from_name: "Anna",
    subject: "Quotation",
    body_text: ENGLISH,
  }),
];

interface Pending {
  args: unknown[];
  options: { signal?: AbortSignal; onDelta?: (text: string) => void };
  resolve: (text: string) => void;
}

let calls: Pending[];

function byHand(...args: unknown[]) {
  return new Promise<string>((resolve) => {
    calls.push({ args, options: (args[args.length - 1] ?? {}) as Pending["options"], resolve });
  });
}

function replyEditor(): Editor {
  const element = document.querySelector(".ProseMirror") as (HTMLElement & { editor?: Editor }) | null;
  if (!element?.editor) throw new Error("the reply box is not open");
  return element.editor;
}

async function arrive(call: Pending, text: string) {
  await act(async () => {
    call.options.onDelta?.(text);
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });
}

async function finish(call: Pending, text: string) {
  await act(async () => {
    call.resolve(text);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

/** Opens the reply box and waits for the AI to be ready on its editor. */
async function openReply(label = "Rispondi") {
  render(<InlineReply thread={thread} messages={messages} accountId="acc-1" onSent={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: label }));
  await screen.findByRole("button", { name: "Scrivi con l'AI" });
}

beforeAll(() => {
  // jsdom lays nothing out: the editor asks where the cursor is when it takes the focus.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

beforeEach(() => {
  vi.clearAllMocks();
  calls = [];
  writing.rewriteText.mockImplementation(byHand);
  writing.draftMessage.mockImplementation(byHand);
  writing.translateWriting.mockImplementation(byHand);
  writing.getWritingStyleForDraft.mockResolvedValue(null);
  writing.prepareWritingStyle.mockResolvedValue(undefined);
  autoDraft.isAutoDraftEnabled.mockResolvedValue(false);
  autoDraft.generateAutoDraft.mockResolvedValue(null);
  useAccountStore.setState({ accounts: [account], activeAccountId: "acc-1" });
  Element.prototype.scrollIntoView = vi.fn();
});

describe("InlineReply: writing with AI", () => {
  it("writes the reply from the conversation it sits under", async () => {
    await openReply();

    fireEvent.click(screen.getByRole("button", { name: /Aiutami a scrivere/ }));
    const input = screen.getByPlaceholderText("Cosa vuoi dire?");
    fireEvent.change(input, { target: { value: "mando il preventivo domani" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(writing.draftMessage).toHaveBeenCalledTimes(1));

    expect(calls[0]!.args[0]).toMatchObject({
      kind: "reply",
      instructions: "mando il preventivo domani",
      // The messages on screen: nothing is read again from the database.
      thread: messages,
      writer: { name: "Federico", email: "io@example.com" },
    });
    expect(writing.getWritingStyleForDraft).toHaveBeenCalledWith("acc-1");

    await arrive(calls[0]!, "Hello Anna,");
    await finish(calls[0]!, "Hello Anna,\n\nI will send the quotation tomorrow.");

    expect(replyEditor().getHTML()).toBe("<p>Hello Anna,</p><p>I will send the quotation tomorrow.</p>");
    const bar = within(screen.getByTestId("ai-review-bar"));
    expect(bar.getByRole("button", { name: "Tieni" })).toBeEnabled();
    fireEvent.click(bar.getByRole("button", { name: "Annulla" }));
    expect(replyEditor().getHTML()).toBe("<p></p>");
  });

  it("opens the same row from the AI button under the editor", async () => {
    await openReply();

    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    expect(screen.getByPlaceholderText("Cosa vuoi dire?")).toBeInTheDocument();

    // Escape closes the row and nothing else: the reply box stays open.
    fireEvent.keyDown(screen.getByPlaceholderText("Cosa vuoi dire?"), { key: "Escape" });
    expect(screen.queryByPlaceholderText("Cosa vuoi dire?")).toBeNull();
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });

  it("stops on Escape with the text back as it was, instead of emptying and closing the reply box", async () => {
    await openReply();
    act(() => {
      replyEditor().commands.setContent("<p>ciao anna ti mando il preventivo domani</p>");
    });
    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    fireEvent.click(screen.getByRole("button", { name: "Migliora" }));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));
    await arrive(calls[0]!, "Ciao An");
    expect(replyEditor().getHTML()).toBe("<p>Ciao An</p>");

    fireEvent.keyDown(replyEditor().view.dom, { key: "Escape" });

    expect(calls[0]!.options.signal?.aborted).toBe(true);
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
    expect(replyEditor().getHTML()).toBe("<p>ciao anna ti mando il preventivo domani</p>");

    // With no job writing, Escape does what it always did here.
    fireEvent.keyDown(replyEditor().view.dom, { key: "Escape" });
    expect(document.querySelector(".ProseMirror")).toBeNull();
  });

  it("does not send while the text is arriving, and never sends half of it", async () => {
    await openReply();
    act(() => {
      replyEditor().commands.setContent("<p>ciao anna ti mando il preventivo domani</p>");
    });
    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    fireEvent.click(screen.getByRole("button", { name: "Migliora" }));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));
    await arrive(calls[0]!, "Ciao An");

    expect(screen.getByRole("button", { name: "Reply" })).toBeDisabled();

    // Ctrl+Enter still sends: what leaves is the user's own text, whole.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await act(async () => {
      fireEvent.keyDown(window, { key: "Enter", ctrlKey: true });
      await vi.advanceTimersByTimeAsync(50);
    });
    vi.useRealTimers();

    await waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    const raw = atob(String(sendEmail.mock.calls[0]![1]).replace(/-/g, "+").replace(/_/g, "/"));
    expect(calls[0]!.options.signal?.aborted).toBe(true);
    expect(raw).not.toContain("Ciao An");
  });

  it("stops the job when the reply box is closed", async () => {
    await openReply();
    act(() => {
      replyEditor().commands.setContent("<p>ciao anna ti mando il preventivo domani</p>");
    });
    const editor = replyEditor();
    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    fireEvent.click(screen.getByRole("button", { name: "Migliora" }));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));
    await arrive(calls[0]!, "Ciao An");

    // The first "Annulla" is the one in the header of the reply box; the other is the bar's.
    fireEvent.click(screen.getAllByRole("button", { name: "Annulla" })[0]!);

    expect(calls[0]!.options.signal?.aborted).toBe(true);
    expect(editor.getHTML()).toBe("<p>ciao anna ti mando il preventivo domani</p>");
  });

  it("offers to translate a reply written in another language than the message received", async () => {
    await openReply();
    act(() => {
      replyEditor().commands.setContent(`<p>${ITALIAN}</p>`);
    });

    const chip = await screen.findByRole("button", { name: /Traduci la risposta in inglese/ }, { timeout: 3000 });
    fireEvent.click(chip);
    await waitFor(() => expect(writing.translateWriting).toHaveBeenCalledTimes(1));

    expect(calls[0]!.args.slice(0, 2)).toEqual([ITALIAN, "en"]);
    expect(screen.queryByRole("button", { name: /Traduci la risposta/ })).toBeNull();
    await finish(calls[0]!, ENGLISH);
    expect(replyEditor().getHTML()).toBe(`<p>${ENGLISH}</p>`);
    expect(within(screen.getByTestId("ai-review-bar")).getByRole("button", { name: "Tieni" })).toBeEnabled();
  });

  it("does not offer a translation when forwarding", async () => {
    await openReply("Inoltra");
    act(() => {
      replyEditor().commands.setContent(`<p>${ITALIAN}</p>`);
    });
    await new Promise((resolve) => setTimeout(resolve, 900));

    expect(screen.queryByRole("button", { name: /Traduci la risposta/ })).toBeNull();
  });

  it("stays out of the way while the automatic draft is being prepared", async () => {
    autoDraft.isAutoDraftEnabled.mockResolvedValue(true);
    let deliver: (draft: string | null) => void = () => {};
    autoDraft.generateAutoDraft.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          deliver = resolve;
        }),
    );
    render(<InlineReply thread={thread} messages={messages} accountId="acc-1" onSent={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Rispondi" }));
    await screen.findByText("Generazione bozza...");

    expect(screen.queryByRole("button", { name: "Scrivi con l'AI" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Aiutami a scrivere/ })).toBeNull();

    await act(async () => {
      deliver("<p>Bozza automatica.</p>");
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });

    expect(await screen.findByRole("button", { name: "Scrivi con l'AI" })).toBeInTheDocument();
    expect(replyEditor().getHTML()).toBe("<p>Bozza automatica.</p>");
  });
});
