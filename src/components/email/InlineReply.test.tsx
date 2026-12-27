import type { Editor } from "@tiptap/core";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The reply box under a conversation with its real editor and the real AI
 * engine; only the model calls, the database and the mail provider are replaced.
 */

const { writing, autoDraft, sendEmail, feature, getAliasesForAccount, getDefaultSignature } = vi.hoisted(() => ({
  feature: { usable: true },
  getAliasesForAccount: vi.fn(),
  getDefaultSignature: vi.fn(),
  writing: {
    rewriteText: vi.fn(),
    draftMessage: vi.fn(),
    translateWriting: vi.fn(),
    getWritingStyleForDraft: vi.fn(),
    prepareWritingStyle: vi.fn(),
  },
  autoDraft: { isAutoDraftEnabled: vi.fn(), generateAutoDraft: vi.fn(), regenerateAutoDraft: vi.fn() },
  sendEmail: vi.fn(async (..._args: unknown[]) => ({ success: true })),
}));

vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: () => feature.usable }));
vi.mock("@/services/db/sendAsAliases", () => ({ getAliasesForAccount }));
vi.mock("@/services/ai/inlineWriting", () => writing);
vi.mock("@/services/ai/writingStyleService", () => autoDraft);
vi.mock("@/services/emailActions", () => ({ sendEmail, archiveThread: vi.fn() }));
vi.mock("@/services/db/contacts", () => ({ upsertContact: vi.fn() }));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn().mockResolvedValue("0"),
  setSetting: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/db/signatures", () => ({ getDefaultSignature }));

import { createMockDbMessage } from "@/test/mocks";
import { useAccountStore } from "@/stores/accountStore";
import type { Thread } from "@/stores/threadStore";
import { AiError } from "@/services/ai/errors";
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
async function openReply(label = "Rispondi", conversation = messages) {
  render(<InlineReply thread={thread} messages={conversation} accountId="acc-1" onSent={vi.fn()} />);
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
  feature.usable = true;
  getAliasesForAccount.mockResolvedValue([]);
  getDefaultSignature.mockResolvedValue(null);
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

  /** Ctrl+Enter, and enough time for a message to leave if anything sent one. */
  async function pressSend(target: Element | Window) {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await act(async () => {
      fireEvent.keyDown(target, { key: "Enter", ctrlKey: true });
      await vi.advanceTimersByTimeAsync(200);
    });
    vi.useRealTimers();
  }

  it("does not send while the text is arriving: neither the button nor Ctrl+Enter", async () => {
    await openReply();
    act(() => {
      replyEditor().commands.setContent("<p>ciao anna ti mando il preventivo domani</p>");
    });
    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    fireEvent.click(screen.getByRole("button", { name: "Migliora" }));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));
    await arrive(calls[0]!, "Ciao An");

    expect(screen.getByRole("button", { name: "Invia" })).toBeDisabled();
    await pressSend(replyEditor().view.dom);

    // Nothing left, the reply box is still there and the text goes on arriving.
    expect(sendEmail).not.toHaveBeenCalled();
    expect(calls[0]!.options.signal?.aborted).toBe(false);
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
    await finish(calls[0]!, "Ciao Anna, ti mando il preventivo domani.");
    expect(replyEditor().getHTML()).toBe("<p>Ciao Anna, ti mando il preventivo domani.</p>");

    // Once the text is there, the same keys send it, whole.
    await pressSend(replyEditor().view.dom);
    await waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    const raw = atob(String(sendEmail.mock.calls[0]![1]).replace(/-/g, "+").replace(/_/g, "/"));
    expect(raw).toContain("Ciao Anna, ti mando il preventivo domani.");
  });

  it("sends the signature cleaned of anything that runs, as the composer does", async () => {
    getDefaultSignature.mockResolvedValue({ body_html: '<p>Federico</p><img src="x" onerror="alert(1)"><script>alert(2)</script>' });
    await openReply();
    act(() => {
      replyEditor().commands.setContent("<p>ciao anna</p>");
    });

    await pressSend(replyEditor().view.dom);

    await waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    const raw = atob(String(sendEmail.mock.calls[0]![1]).replace(/-/g, "+").replace(/_/g, "/"));
    expect(raw).toContain("<p>Federico</p>");
    expect(raw).not.toContain("onerror");
    expect(raw).not.toContain("alert(");
  });

  it("does not send an empty reply when Ctrl+Enter is pressed while the reply is being drafted", async () => {
    await openReply();
    fireEvent.click(screen.getByRole("button", { name: /Aiutami a scrivere/ }));
    fireEvent.click(screen.getByRole("button", { name: "Scrivi la risposta" }));
    await waitFor(() => expect(writing.draftMessage).toHaveBeenCalledTimes(1));

    // Before any text has arrived, and with the first of it on the page.
    await pressSend(replyEditor().view.dom);
    await arrive(calls[0]!, "Hello Anna,");
    await pressSend(window);

    expect(sendEmail).not.toHaveBeenCalled();
    expect(calls[0]!.options.signal?.aborted).toBe(false);
    expect(replyEditor().getHTML()).toBe("<p>Hello Anna,</p>");
  });

  it("takes Ctrl+Enter in «Cosa vuoi dire?» as the request to write, and sends nothing", async () => {
    await openReply();
    fireEvent.click(screen.getByRole("button", { name: /Aiutami a scrivere/ }));
    const input = screen.getByPlaceholderText("Cosa vuoi dire?");
    fireEvent.change(input, { target: { value: "confermo per lunedì" } });

    await pressSend(input);

    expect(sendEmail).not.toHaveBeenCalled();
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
    await waitFor(() => expect(writing.draftMessage).toHaveBeenCalledTimes(1));
    expect(calls[0]!.args[0]).toMatchObject({ kind: "reply", instructions: "confermo per lunedì" });
  });

  it("does not send from «Come vuoi cambiarlo?» either", async () => {
    await openReply();
    act(() => {
      replyEditor().commands.setContent("<p>ciao anna ti mando il preventivo domani</p>");
    });
    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    const input = screen.getByPlaceholderText("Come vuoi cambiarlo?");

    // An empty request does nothing at all; a written one is a request to rewrite.
    await pressSend(input);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(writing.rewriteText).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "più breve" } });
    await pressSend(input);
    expect(sendEmail).not.toHaveBeenCalled();
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));
    expect(calls[0]!.options).toMatchObject({ instruction: "più breve" });
  });

  it("takes the text just written back on Escape, instead of emptying and closing the reply box", async () => {
    await openReply();
    act(() => {
      replyEditor().commands.setContent("<p>ciao anna ti mando il preventivo domani</p>");
    });
    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    fireEvent.click(screen.getByRole("button", { name: "Migliora" }));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));
    await finish(calls[0]!, "Ciao Anna, ti mando il preventivo domani.");
    expect(screen.getByTestId("ai-review-bar")).toBeInTheDocument();

    fireEvent.keyDown(replyEditor().view.dom, { key: "Escape" });

    expect(document.querySelector(".ProseMirror")).not.toBeNull();
    expect(replyEditor().getHTML()).toBe("<p>ciao anna ti mando il preventivo domani</p>");
    expect(screen.queryByTestId("ai-review-bar")).toBeNull();
  });

  it("neither empties nor closes the reply box when Escape is pressed on one of its buttons while the AI text waits", async () => {
    await openReply();
    act(() => {
      replyEditor().commands.setContent("<p>ciao anna ti mando il preventivo domani</p>");
    });
    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    fireEvent.click(screen.getByRole("button", { name: "Migliora" }));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));
    await finish(calls[0]!, "Ciao Anna, ti mando il preventivo domani.");

    // Not a key pressed on the text: the AI's text stays, and so does the reply.
    fireEvent.keyDown(screen.getByRole("button", { name: "Invia" }), { key: "Escape" });

    expect(document.querySelector(".ProseMirror")).not.toBeNull();
    expect(replyEditor().getHTML()).toBe("<p>Ciao Anna, ti mando il preventivo domani.</p>");
    expect(screen.getByTestId("ai-review-bar")).toBeInTheDocument();
  });

  it("takes the reply drafted by the AI back, and keeps the reply box open, when Escape is pressed on its bar", async () => {
    await openReply();
    fireEvent.click(screen.getByRole("button", { name: /Aiutami a scrivere/ }));
    fireEvent.click(screen.getByRole("button", { name: "Scrivi la risposta" }));
    await waitFor(() => expect(writing.draftMessage).toHaveBeenCalledTimes(1));
    await finish(calls[0]!, "Hello Anna,\n\nI will send it tomorrow.");

    // The key closes the AI's bar (as «Annulla» does), not the reply box.
    fireEvent.keyDown(within(screen.getByTestId("ai-review-bar")).getByRole("button", { name: "Tieni" }), { key: "Escape" });

    expect(document.querySelector(".ProseMirror")).not.toBeNull();
    expect(replyEditor().getHTML()).toBe("<p></p>");
  });

  it("closes the notice of a failed job on Escape, with the reply as it was", async () => {
    const { AiError } = await import("@/services/ai/errors");
    writing.rewriteText.mockRejectedValueOnce(new AiError("QUOTA_EXCEEDED"));
    await openReply();
    act(() => {
      replyEditor().commands.setContent("<p>ciao anna ti mando il preventivo domani</p>");
    });
    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    fireEvent.click(screen.getByRole("button", { name: "Migliora" }));
    await screen.findByRole("alert");

    fireEvent.keyDown(replyEditor().view.dom, { key: "Escape" });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(replyEditor().getHTML()).toBe("<p>ciao anna ti mando il preventivo domani</p>");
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
    await screen.findByText("Preparo una bozza…");

    expect(screen.queryByRole("button", { name: "Scrivi con l'AI" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Aiutami a scrivere/ })).toBeNull();

    await act(async () => {
      deliver("<p>Bozza automatica.</p>");
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });

    expect(await screen.findByRole("button", { name: "Scrivi con l'AI" })).toBeInTheDocument();
    expect(replyEditor().getHTML()).toBe("<p>Bozza automatica.</p>");
    // Said in words: a text the user did not write must not pass for theirs.
    expect(screen.getByText(/Bozza scritta dall'AI/)).toHaveAttribute("title", "Generato dall'AI: può contenere errori");
    expect(screen.getByTitle("Elimina la bozza")).toBeInTheDocument();
  });

  it("lets the user write instead of waiting for the draft", async () => {
    autoDraft.isAutoDraftEnabled.mockResolvedValue(true);
    let signal: AbortSignal | undefined;
    autoDraft.generateAutoDraft.mockImplementation((...args: unknown[]) => {
      signal = (args.find((a) => a && typeof a === "object" && "signal" in a) as { signal?: AbortSignal })?.signal;
      return new Promise(() => {});
    });
    render(<InlineReply thread={thread} messages={messages} accountId="acc-1" onSent={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Rispondi" }));

    fireEvent.click(await screen.findByRole("button", { name: "Scrivo io" }));

    expect(screen.queryByText("Preparo una bozza…")).toBeNull();
    expect(signal?.aborted).toBe(true);
    expect(await screen.findByRole("button", { name: "Scrivi con l'AI" })).toBeInTheDocument();
  });

  it("says why «Rigenera» gave no new draft, and keeps the one there", async () => {
    autoDraft.isAutoDraftEnabled.mockResolvedValue(true);
    autoDraft.generateAutoDraft.mockResolvedValue("<p>Prima bozza.</p>");
    autoDraft.regenerateAutoDraft.mockRejectedValueOnce(new AiError("AUTH_ERROR", "Chiave rifiutata."));
    render(<InlineReply thread={thread} messages={messages} accountId="acc-1" onSent={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Rispondi" }));

    fireEvent.click(await screen.findByTitle("Rigenera la bozza"));

    expect(await screen.findByRole("alert")).toHaveTextContent("Bozza non rigenerata. Chiave rifiutata.");
    expect(screen.getByRole("button", { name: "Apri le impostazioni AI" })).toBeInTheDocument();
    expect(replyEditor().getHTML()).toBe("<p>Prima bozza.</p>");

    autoDraft.regenerateAutoDraft.mockResolvedValueOnce("<p>Seconda bozza.</p>");
    fireEvent.click(screen.getByTitle("Rigenera la bozza"));
    await waitFor(() => expect(replyEditor().getHTML()).toBe("<p>Seconda bozza.</p>"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not take a message sent from one of the user's other addresses for the message received", async () => {
    // The user answered from an address they send as; the last message received is the English one.
    getAliasesForAccount.mockResolvedValue([{ id: "al-1", account_id: "acc-1", email: "vendite@example.com" }]);
    const conversation = [
      ...messages,
      createMockDbMessage({
        id: "m2",
        account_id: "acc-1",
        thread_id: "t-1",
        from_address: "vendite@example.com",
        subject: "Quotation",
        body_text: ITALIAN,
      }),
    ];
    await openReply("Rispondi", conversation);
    await waitFor(() => expect(getAliasesForAccount).toHaveBeenCalledWith("acc-1"));
    act(() => {
      replyEditor().commands.setContent(`<p>${ITALIAN}</p>`);
    });

    expect(
      await screen.findByRole("button", { name: /Traduci la risposta in inglese/ }, { timeout: 3000 }),
    ).toBeInTheDocument();
  });

  it("says in Italian what its send button does", async () => {
    await openReply();
    expect(screen.getByRole("button", { name: "Invia" })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Inoltra" })[0]!);
    // The mode tab and the send button.
    expect(screen.getAllByRole("button", { name: "Inoltra" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /^(Reply|Reply All|Forward)$/ })).toBeNull();
  });
});

describe("InlineReply: with writing with AI switched off", () => {
  it("shows nothing of it, and the reply box works as it always did", async () => {
    feature.usable = false;
    render(<InlineReply thread={thread} messages={messages} accountId="acc-1" onSent={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Rispondi" }));
    await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());

    expect(screen.queryByRole("button", { name: "Scrivi con l'AI" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Aiutami a scrivere/ })).toBeNull();
    expect(screen.queryByTestId("ai-writing-row")).toBeNull();
    expect(screen.queryByTestId("ai-selection-bar")).toBeNull();

    // The shortcut opens nothing, and a reply in another language is offered no translation.
    act(() => {
      replyEditor().commands.setContent(`<p>${ITALIAN}</p>`);
      replyEditor().storage.aiWriting.onShortcut?.();
    });
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(screen.queryByTestId("ai-writing-row")).toBeNull();
    expect(screen.queryByRole("button", { name: /Traduci la risposta/ })).toBeNull();

    // Writing and sending are untouched.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await act(async () => {
      fireEvent.keyDown(replyEditor().view.dom, { key: "Enter", ctrlKey: true });
      await vi.advanceTimersByTimeAsync(200);
    });
    vi.useRealTimers();
    await waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    expect(writing.rewriteText).not.toHaveBeenCalled();
    expect(writing.draftMessage).not.toHaveBeenCalled();
    expect(writing.translateWriting).not.toHaveBeenCalled();
  });
});
