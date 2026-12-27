import type { Editor } from "@tiptap/core";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The composer with its real editor and the real AI engine; only the model
 * calls, the database and the mail provider are replaced.
 */

const { writing, loadThreadMessagesForAi, createDraft, updateDraft, getTemplatesForAccount, interpolateVariables, feature } =
  vi.hoisted(() => ({
    feature: { usable: true },
    writing: {
      rewriteText: vi.fn(),
      draftMessage: vi.fn(),
      translateWriting: vi.fn(),
      getWritingStyleForDraft: vi.fn(),
      prepareWritingStyle: vi.fn(),
    },
    loadThreadMessagesForAi: vi.fn(),
    createDraft: vi.fn(),
    updateDraft: vi.fn(),
    getTemplatesForAccount: vi.fn(),
    interpolateVariables: vi.fn(),
  }));

vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: () => feature.usable }));
vi.mock("@/services/ai/inlineWriting", () => writing);
vi.mock("@/services/ai/context", async (original) => ({
  ...(await original<typeof import("@/services/ai/context")>()),
  loadThreadMessagesForAi,
}));

vi.mock("./AddressInput", () => ({ AddressInput: () => null }));
vi.mock("./AttachmentPicker", () => ({ AttachmentPicker: () => null }));
vi.mock("./ScheduleSendDialog", () => ({ ScheduleSendDialog: () => null }));
vi.mock("./SignatureSelector", () => ({ SignatureSelector: () => null }));
vi.mock("./TemplatePicker", () => ({ TemplatePicker: () => null }));

vi.mock("@/services/emailActions", () => ({
  sendEmail: vi.fn(async () => ({ success: true })),
  archiveThread: vi.fn(),
  deleteDraft: vi.fn(),
  createDraft,
  updateDraft,
}));
vi.mock("@/services/db/contacts", () => ({ upsertContact: vi.fn() }));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn().mockResolvedValue(null),
  setSetting: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/db/scheduledEmails", () => ({ insertScheduledEmail: vi.fn() }));
vi.mock("@/services/db/signatures", () => ({ getDefaultSignature: vi.fn().mockResolvedValue(null) }));
vi.mock("@/services/db/sendAsAliases", () => ({
  getAliasesForAccount: vi.fn().mockResolvedValue([]),
  mapDbAlias: (alias: unknown) => alias,
}));
vi.mock("@/services/db/templates", () => ({ getTemplatesForAccount }));
vi.mock("@/utils/templateVariables", () => ({ interpolateVariables }));

import { createMockDbMessage } from "@/test/mocks";
import { useAccountStore } from "@/stores/accountStore";
import { useComposerStore } from "@/stores/composerStore";
import { ComposerInConversation } from "@/test/ComposerInConversation";
import { positionOf, replyQuote, selectText } from "./ai/testEditor";

const work = { id: "acc-work", email: "me@work.example", displayName: "Lavoro", avatarUrl: null, isActive: true };

interface Pending {
  args: unknown[];
  options: { signal?: AbortSignal; onDelta?: (text: string) => void };
  resolve: (text: string) => void;
  reject: (err: unknown) => void;
}

let calls: Pending[];

/** A model call the test answers by hand. */
function byHand(...args: unknown[]) {
  return new Promise<string>((resolve, reject) => {
    calls.push({ args, options: (args[args.length - 1] ?? {}) as Pending["options"], resolve, reject });
  });
}

/** The composer's editor: Tiptap leaves it on the element it writes in. */
function composerEditor(): Editor {
  const element = document.querySelector(".ProseMirror") as (HTMLElement & { editor?: Editor }) | null;
  if (!element?.editor) throw new Error("the composer's editor is not on the page");
  return element.editor;
}

function body(): string {
  return composerEditor().getHTML();
}

/** A button of the bar under the AI text (the toolbar has an "Annulla" of its own: undo). */
function barButton(name: string): HTMLElement {
  return within(screen.getByTestId("ai-review-bar")).getByRole("button", { name });
}

/** One piece of text arrives and is painted. */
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

async function openWith(opts: Parameters<ReturnType<typeof useComposerStore.getState>["openComposer"]>[0]) {
  act(() => {
    useComposerStore.getState().openComposer(opts);
  });
  await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
  // The toolbar's AI button appears once the engine is on the editor.
  await screen.findByRole("button", { name: "Scrivi con l'AI" });
}

beforeAll(() => {
  // jsdom lays nothing out: the editor asks where its text is once it has the focus.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

beforeEach(() => {
  vi.clearAllMocks();
  feature.usable = true;
  calls = [];
  writing.rewriteText.mockImplementation(byHand);
  writing.draftMessage.mockImplementation(byHand);
  writing.translateWriting.mockImplementation(byHand);
  writing.getWritingStyleForDraft.mockResolvedValue(null);
  writing.prepareWritingStyle.mockResolvedValue(undefined);
  loadThreadMessagesForAi.mockResolvedValue([]);
  getTemplatesForAccount.mockResolvedValue([]);
  createDraft.mockResolvedValue({ data: { draftId: "d-1" } });
  updateDraft.mockResolvedValue({});
  interpolateVariables.mockImplementation(async (html: string) => html);
  useComposerStore.getState().closeComposer();
  useAccountStore.setState({ accounts: [work], activeAccountId: "acc-work" });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Composer: the body it opens with", () => {
  // The editor outlives the composer window. It used to keep the text of the
  // message before: a draft handed over with openComposer({ bodyHtml }) was
  // in the store, and not on the screen.
  it("takes the new body every time it opens", async () => {
    render(<ComposerInConversation />);
    await openWith({ bodyHtml: "<p>primo corpo</p>" });
    expect(body()).toBe("<p>primo corpo</p>");

    act(() => useComposerStore.getState().closeComposer());
    await waitFor(() => expect(document.querySelector(".ProseMirror")).toBeNull());
    await openWith({ bodyHtml: "<p>secondo corpo</p>" });

    expect(body()).toBe("<p>secondo corpo</p>");
    expect(useComposerStore.getState().bodyHtml).toBe("<p>secondo corpo</p>");
  });

  it("takes the new body when another message is opened over the one being written", async () => {
    render(<ComposerInConversation />);
    await openWith({ bodyHtml: "<p>primo corpo</p>" });

    act(() => useComposerStore.getState().openComposer({ bodyHtml: "<p>bozza dell'assistente</p>" }));

    expect(body()).toBe("<p>bozza dell'assistente</p>");
  });

  it("does not undo into the message before", async () => {
    render(<ComposerInConversation />);
    await openWith({ bodyHtml: "<p>primo corpo</p>" });
    act(() => {
      composerEditor().commands.insertContentAt(1, "scritto a mano ");
    });
    expect(body()).toBe("<p>scritto a mano primo corpo</p>");

    act(() => useComposerStore.getState().openComposer({ bodyHtml: "<p>secondo corpo</p>" }));
    act(() => {
      composerEditor().commands.undo();
    });

    expect(body()).toBe("<p>secondo corpo</p>");
  });

  it("opens empty after a message with text", async () => {
    render(<ComposerInConversation />);
    await openWith({ bodyHtml: "<p>primo corpo</p>" });
    expect(screen.queryByRole("button", { name: /Aiutami a scrivere/ })).toBeNull();

    act(() => useComposerStore.getState().closeComposer());
    await waitFor(() => expect(document.querySelector(".ProseMirror")).toBeNull());
    await openWith(undefined);

    expect(body()).toBe("<p></p>");
    // The hint follows the new, empty document.
    expect(await screen.findByRole("button", { name: /Aiutami a scrivere/ })).toBeInTheDocument();
  });

  // "Scrivi" pressed again, the keyboard shortcut, the system-wide one: they
  // all ask for a blank message, and used to throw away the one on screen.
  it("keeps the message being written, and its undo, when a blank one is asked for over it", async () => {
    render(<ComposerInConversation />);
    await openWith({ bodyHtml: "<p>primo corpo</p>", subject: "Oggetto mio", to: ["mario@example.com"] });
    act(() => {
      composerEditor().commands.insertContentAt(1, "scritto a mano ");
    });
    const opened = useComposerStore.getState().openCount;

    act(() => useComposerStore.getState().openComposer());

    expect(body()).toBe("<p>scritto a mano primo corpo</p>");
    expect(useComposerStore.getState()).toMatchObject({
      isOpen: true,
      openCount: opened,
      subject: "Oggetto mio",
      to: ["mario@example.com"],
      bodyHtml: "<p>scritto a mano primo corpo</p>",
    });
    act(() => {
      composerEditor().commands.undo();
    });
    expect(body()).toBe("<p>primo corpo</p>");
  });

  it("saves what was being written as a draft when another message takes its place", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ComposerInConversation />);
    await openWith({ bodyHtml: "<p>primo corpo</p>", subject: "Primo" });
    act(() => {
      composerEditor().commands.insertContentAt(1, "scritto a mano ");
    });
    expect(createDraft).not.toHaveBeenCalled();

    // A reply opened from a notification, a draft handed over by the assistant.
    await act(async () => {
      useComposerStore.getState().openComposer({ bodyHtml: "<p>secondo corpo</p>", subject: "Secondo" });
      await vi.advanceTimersByTimeAsync(50);
    });

    // Saved at once, not three seconds later: the text is no longer on screen.
    expect(createDraft).toHaveBeenCalledTimes(1);
    const saved = atob(String(createDraft.mock.calls[0]![1]).replace(/-/g, "+").replace(/_/g, "/"));
    expect(saved).toContain("Subject: Primo");
    expect(saved).toContain("scritto a mano primo corpo");
    expect(body()).toBe("<p>secondo corpo</p>");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    // The draft is the first message's: the second one does not take its id, and
    // is not saved for having been opened.
    expect(useComposerStore.getState().draftId).toBeNull();
    expect(createDraft).toHaveBeenCalledTimes(1);
    expect(updateDraft).not.toHaveBeenCalled();
  });

  it("does not save an untouched message that another one takes the place of", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ComposerInConversation />);
    await openWith({ bodyHtml: "<p>primo corpo</p>", subject: "Primo" });

    await act(async () => {
      useComposerStore.getState().openComposer({ bodyHtml: "<p>secondo corpo</p>", subject: "Secondo" });
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(createDraft).not.toHaveBeenCalled();
  });
});

describe("Composer: the message being answered", () => {
  it("keeps the quoted message as a block of its own, and does not count opening it as a change", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ComposerInConversation />);
    await openWith({ mode: "reply", threadId: "t-1", subject: "Re: Riunione", bodyHtml: replyQuote() });

    const { doc } = composerEditor().state;
    expect(doc.child(1).type.name).toBe("quotedMessage");
    // The empty line under it is there from the start.
    expect(doc.lastChild?.type.name).toBe("paragraph");

    act(() => {
      composerEditor().commands.focus("end");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    // Opened and clicked in, nothing typed: the store has the body it was given and no draft was saved.
    expect(useComposerStore.getState().bodyHtml).toBe(replyQuote());
    expect(createDraft).not.toHaveBeenCalled();
  });

  it("sends the quoted message with the line on its left, as the app builds it", async () => {
    render(<ComposerInConversation />);
    await openWith({ mode: "reply", threadId: "t-1", subject: "Re: Riunione", bodyHtml: replyQuote() });

    act(() => {
      composerEditor().commands.insertContentAt(1, "Va bene lunedì.");
    });

    const html = useComposerStore.getState().bodyHtml;
    expect(html.startsWith("<p>Va bene lunedì.")).toBe(true);
    expect(html).toMatch(/<div data-quoted-message="" style="[^"]*border-left:\s*2px solid/);
    expect(html).toContain("Ciao, ci vediamo lunedì?");
  });

  it("leaves the quoted message alone when the user has typed on its first line", async () => {
    render(<ComposerInConversation />);
    await openWith({ mode: "reply", threadId: "t-1", subject: "Re: Riunione", bodyHtml: `<p>ciao mario va bene</p>${replyQuote()}` });
    act(() => {
      const editor = composerEditor();
      editor.commands.insertContentAt(positionOf(editor, "Il 1/2/2026"), "come dicevi ");
    });

    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    fireEvent.click(screen.getByRole("button", { name: "Correggi" }));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));

    // Only the user's own line goes to the model, and only that line changes.
    expect(calls[0]!.args[0]).toBe("ciao mario va bene");
    await finish(calls[0]!, "Ciao Mario, va bene.");
    expect(body().startsWith("<p>Ciao Mario, va bene.</p>")).toBe(true);
    expect(body()).toContain("come dicevi Il 1/2/2026");
    expect(body()).toContain("Ciao, ci vediamo lunedì?");
  });
});

describe("Composer: the conversation a draft is written from", () => {
  const first = [createMockDbMessage({ id: "m1", from_address: "mario@example.com", body_text: "Ci vediamo lunedì?" })];
  const second = [
    ...first,
    createMockDbMessage({ id: "m2", from_address: "mario@example.com", body_text: "Anzi no: martedì." }),
  ];
  const reply = {
    mode: "reply" as const,
    threadId: "t-1",
    threadAccountId: "acc-work",
    subject: "Re: Riunione",
    to: ["mario@example.com"],
    bodyHtml: replyQuote(),
  };

  async function draftReply() {
    fireEvent.click(await screen.findByRole("button", { name: /Aiutami a scrivere/ }));
    fireEvent.click(screen.getByRole("button", { name: "Scrivi la risposta" }));
  }

  // The engine lives as long as the app: the second reply to the same
  // conversation used to be written from the messages read for the first.
  it("is read again when the same conversation is answered a second time", async () => {
    loadThreadMessagesForAi.mockResolvedValueOnce(first).mockResolvedValue(second);
    render(<ComposerInConversation />);
    await openWith(reply);
    await draftReply();
    await waitFor(() => expect(writing.draftMessage).toHaveBeenCalledTimes(1));
    expect(calls[0]!.args[0]).toMatchObject({ kind: "reply", thread: first });
    await finish(calls[0]!, "Va bene lunedì.");

    act(() => useComposerStore.getState().closeComposer());
    await waitFor(() => expect(document.querySelector(".ProseMirror")).toBeNull());
    // Meanwhile another message has arrived in the conversation.
    await openWith(reply);
    await draftReply();
    await waitFor(() => expect(writing.draftMessage).toHaveBeenCalledTimes(2));

    expect(calls[1]!.args[0]).toMatchObject({ kind: "reply", thread: second });
  });

  it("is read again at the second draft asked in the same composer", async () => {
    loadThreadMessagesForAi.mockResolvedValueOnce(first).mockResolvedValue(second);
    render(<ComposerInConversation />);
    await openWith(reply);
    await draftReply();
    await waitFor(() => expect(writing.draftMessage).toHaveBeenCalledTimes(1));
    await finish(calls[0]!, "Va bene lunedì.");
    fireEvent.click(barButton("Annulla"));

    await draftReply();
    await waitFor(() => expect(writing.draftMessage).toHaveBeenCalledTimes(2));
    expect(calls[1]!.args[0]).toMatchObject({ kind: "reply", thread: second });
  });

  // The drafts folder opens every draft as a new message, in its conversation.
  it("is the conversation before the draft, for a reply taken up again from the drafts folder", async () => {
    const ownDraft = createMockDbMessage({ id: "m3", from_address: "me@work.example", body_text: "" });
    loadThreadMessagesForAi.mockResolvedValue([...second, ownDraft]);
    render(<ComposerInConversation />);
    await openWith({
      mode: "new",
      threadId: "t-1",
      threadAccountId: "acc-work",
      subject: "Re: Riunione",
      to: ["mario@example.com"],
      bodyHtml: "",
      draftId: "d-9",
    });

    fireEvent.click(await screen.findByRole("button", { name: /Aiutami a scrivere/ }));
    // It is a reply: it can be written from the conversation alone.
    fireEvent.click(await screen.findByRole("button", { name: "Scrivi la risposta" }));
    await waitFor(() => expect(writing.draftMessage).toHaveBeenCalledTimes(1));

    expect(loadThreadMessagesForAi).toHaveBeenCalledWith("acc-work", "t-1");
    expect(calls[0]!.args[0]).toMatchObject({ kind: "reply", instructions: "", thread: second });
  });

  it("is none for a draft that starts a conversation: it is written as the new message it is", async () => {
    const ownDraft = createMockDbMessage({ id: "m1", from_address: "me@work.example", body_text: "" });
    loadThreadMessagesForAi.mockResolvedValue([ownDraft]);
    render(<ComposerInConversation />);
    await openWith({ mode: "new", threadId: "t-2", threadAccountId: "acc-work", subject: "Cena", bodyHtml: "", draftId: "d-3" });
    await waitFor(() => expect(loadThreadMessagesForAi).toHaveBeenCalled());

    fireEvent.click(await screen.findByRole("button", { name: /Aiutami a scrivere/ }));
    // Notes are needed: there is no conversation to answer.
    expect(screen.getByRole("button", { name: "Scrivi" })).toBeDisabled();
    const input = screen.getByPlaceholderText("Cosa vuoi dire?");
    fireEvent.change(input, { target: { value: "invito a cena sabato" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(writing.draftMessage).toHaveBeenCalledTimes(1));

    expect(calls[0]!.args[0]).toMatchObject({ kind: "new", thread: [] });
  });
});

describe("Composer: with writing with AI switched off", () => {
  it("shows nothing of it, and the editor works as it always did", async () => {
    feature.usable = false;
    render(<ComposerInConversation />);
    act(() => {
      useComposerStore.getState().openComposer({
        mode: "reply",
        threadId: "t-1",
        subject: "Re: Riunione",
        to: ["mario@example.com"],
        bodyHtml: replyQuote(),
      });
    });
    await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
    await act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: "Scrivi con l'AI" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Aiutami a scrivere/ })).toBeNull();
    expect(screen.queryByTestId("ai-writing-row")).toBeNull();
    expect(screen.queryByTestId("ai-selection-bar")).toBeNull();

    act(() => {
      const editor = composerEditor();
      editor.commands.insertContentAt(1, "Va bene lunedì, a presto.");
      editor.storage.aiWriting.onShortcut?.();
    });
    await new Promise((resolve) => setTimeout(resolve, 900));

    expect(screen.queryByTestId("ai-writing-row")).toBeNull();
    expect(screen.queryByRole("button", { name: /Traduci la risposta/ })).toBeNull();
    // Nothing was read or asked on the AI's account.
    expect(loadThreadMessagesForAi).not.toHaveBeenCalled();
    expect(writing.rewriteText).not.toHaveBeenCalled();
    expect(writing.draftMessage).not.toHaveBeenCalled();
    // The message itself is written and kept as ever.
    expect(useComposerStore.getState().bodyHtml.startsWith("<p>Va bene lunedì, a presto.")).toBe(true);
    expect(screen.getByRole("button", { name: "Invia" })).toBeEnabled();
  });
});

describe("Composer: «Aiutami a scrivere»", () => {
  it("is what the toolbar's AI button opens on an empty message", async () => {
    render(<ComposerInConversation />);
    await openWith({ subject: "Preventivo", to: ["cliente@example.com"] });

    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));

    expect(screen.getByPlaceholderText("Cosa vuoi dire?")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Migliora" })).toBeNull();
    // A new message needs to be told what to say.
    expect(screen.getByRole("button", { name: "Scrivi" })).toBeDisabled();
  });

  it("writes a new message from the subject and the recipients, with no conversation", async () => {
    render(<ComposerInConversation />);
    await openWith({ subject: "Preventivo", to: ["cliente@example.com"] });
    fireEvent.click(screen.getByRole("button", { name: /Aiutami a scrivere/ }));

    const input = screen.getByPlaceholderText("Cosa vuoi dire?");
    fireEvent.change(input, { target: { value: "chiedi il preventivo per 10 pezzi" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(writing.draftMessage).toHaveBeenCalledTimes(1));

    expect(calls[0]!.args[0]).toMatchObject({
      kind: "new",
      instructions: "chiedi il preventivo per 10 pezzi",
      thread: [],
      subject: "Preventivo",
      to: ["cliente@example.com"],
      writer: { name: "Lavoro", email: "me@work.example" },
      hasSignature: false,
    });
    expect(loadThreadMessagesForAi).not.toHaveBeenCalled();
    // The row gives way to the bar under the text.
    expect(screen.queryByPlaceholderText("Cosa vuoi dire?")).toBeNull();

    await finish(calls[0]!, "Buongiorno,\n\nvorrei un preventivo per 10 pezzi entro [data].");

    expect(body()).toBe("<p>Buongiorno,</p><p>vorrei un preventivo per 10 pezzi entro [data].</p>");
    expect(barButton("Tieni")).toBeEnabled();
    expect(screen.getByTestId("ai-review-bar")).toHaveTextContent("AI");
  });

  it("writes a reply from the whole conversation, read in the thread's own account", async () => {
    const conversation = [
      createMockDbMessage({ id: "m1", body_text: "Ci vediamo lunedì?" }),
      createMockDbMessage({ id: "m2", body_text: "Meglio martedì." }),
    ];
    loadThreadMessagesForAi.mockResolvedValue(conversation);
    render(<ComposerInConversation />);
    await openWith({
      mode: "reply",
      threadId: "t-1",
      threadAccountId: "acc-archive",
      subject: "Re: Riunione",
      to: ["mario@example.com"],
      bodyHtml: replyQuote(),
    });

    // The quoted message is not the user's text: the message counts as empty.
    fireEvent.click(await screen.findByRole("button", { name: /Aiutami a scrivere/ }));
    // A reply can be written from the conversation alone.
    fireEvent.click(screen.getByRole("button", { name: "Scrivi la risposta" }));
    await waitFor(() => expect(writing.draftMessage).toHaveBeenCalledTimes(1));

    expect(loadThreadMessagesForAi).toHaveBeenCalledWith("acc-archive", "t-1");
    expect(writing.getWritingStyleForDraft).toHaveBeenCalledWith("acc-work");
    expect(calls[0]!.args[0]).toMatchObject({ kind: "reply", instructions: "", thread: conversation });

    await arrive(calls[0]!, "Ciao Mario,");
    await finish(calls[0]!, "Ciao Mario,\n\nmartedì va bene.");

    const html = body();
    expect(html.startsWith("<p>Ciao Mario,</p><p>martedì va bene.")).toBe(true);
    expect(html).toContain("ha scritto:");
    expect(html).toContain("Ciao, ci vediamo lunedì?");
  });

  it("offers the actions for the whole text, instead, once something is written", async () => {
    render(<ComposerInConversation />);
    await openWith({ bodyHtml: `<p>va bene martedi</p>${replyQuote()}`, mode: "reply", threadId: "t-1" });

    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));

    expect(screen.queryByPlaceholderText("Cosa vuoi dire?")).toBeNull();
    expect(screen.getByPlaceholderText("Come vuoi cambiarlo?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Correggi" }));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));

    // Only what the user wrote goes to the model: not the quoted message.
    expect(calls[0]!.args.slice(0, 2)).toEqual(["va bene martedi", "proofread"]);
    await finish(calls[0]!, "Va bene martedì.");
    expect(body().startsWith("<p>Va bene martedì.</p>")).toBe(true);
    expect(body()).toContain("Ciao, ci vediamo lunedì?");
  });
});

describe("Composer: while a model is writing", () => {
  async function startRewrite() {
    render(<ComposerInConversation />);
    await openWith({ bodyHtml: "<p>ciao mario ti scrivo per il preventivo</p>", to: ["mario@example.com"] });
    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    fireEvent.click(screen.getByRole("button", { name: "Migliora" }));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));
    return calls[0]!;
  }

  it("keeps the pieces out of the store, and hands it the finished text once", async () => {
    const call = await startRewrite();
    const seen: string[] = [];
    const unsubscribe = useComposerStore.subscribe((state, previous) => {
      if (state.bodyHtml !== previous.bodyHtml) seen.push(state.bodyHtml);
    });

    await arrive(call, "Ciao Mario,");
    await arrive(call, " ti scrivo");
    await arrive(call, " per il preventivo");

    expect(body()).toBe("<p>Ciao Mario, ti scrivo per il preventivo</p>");
    expect(seen).toEqual([]);
    expect(useComposerStore.getState().bodyHtml).toBe("<p>ciao mario ti scrivo per il preventivo</p>");

    await finish(call, "Ciao Mario, ti scrivo per il preventivo.");

    expect(seen).toEqual(["<p>Ciao Mario, ti scrivo per il preventivo.</p>"]);
    unsubscribe();
  });

  it("does not let the draft be saved until the text is finished", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const call = await startRewrite();

    await arrive(call, "Ciao Mario,");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    await arrive(call, " ti scrivo");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    // Twenty seconds of text arriving, well past the autosave's three: nothing saved.
    expect(createDraft).not.toHaveBeenCalled();
    expect(updateDraft).not.toHaveBeenCalled();

    await finish(call, "Ciao Mario, ti scrivo per il preventivo.");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });

    expect(createDraft).toHaveBeenCalledTimes(1);
    const raw = String(createDraft.mock.calls[0]![1]);
    expect(raw).not.toBe("");
    expect(useComposerStore.getState().bodyHtml).toBe("<p>Ciao Mario, ti scrivo per il preventivo.</p>");
  });

  it("saves the original, not the half-written text, when the user stops it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const call = await startRewrite();
    await arrive(call, "Ciao Ma");

    fireEvent.click(barButton("Annulla"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(body()).toBe("<p>ciao mario ti scrivo per il preventivo</p>");
    expect(call.options.signal?.aborted).toBe(true);
    // Nothing changed for the store: there is nothing new to save.
    expect(createDraft).not.toHaveBeenCalled();
    expect(useComposerStore.getState().bodyHtml).toBe("<p>ciao mario ti scrivo per il preventivo</p>");
  });

  it("does not take a model's text for a template shortcut", async () => {
    getTemplatesForAccount.mockResolvedValue([
      { id: "tpl", shortcut: "/grazie", body_html: "<p>Grazie mille per la disponibilità.</p>", subject: null },
    ]);
    const call = await startRewrite();

    await arrive(call, "Scrivi pure /grazie");
    await finish(call, "Scrivi pure /grazie");

    expect(body()).toBe("<p>Scrivi pure /grazie</p>");
    expect(interpolateVariables).not.toHaveBeenCalled();

    // The same characters typed by the user do bring the template in.
    fireEvent.click(barButton("Tieni"));
    act(() => {
      const editor = composerEditor();
      editor.commands.setContent("<p>ok</p>", { emitUpdate: false });
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, " /grazie");
    });
    await waitFor(() => expect(interpolateVariables).toHaveBeenCalledTimes(1));
  });

  // The template's variables are filled in after the shortcut is typed: by
  // then the composer's editor may have been destroyed. `chain()` does
  // nothing on a destroyed editor; this keeps it so.
  it("drops a template that is ready after the composer has gone", async () => {
    getTemplatesForAccount.mockResolvedValue([
      { id: "tpl", shortcut: "/grazie", body_html: "<p>Grazie mille.</p>", subject: null },
    ]);
    let fill: (html: string) => void = () => {};
    interpolateVariables.mockImplementation(() => new Promise<string>((resolve) => (fill = resolve)));
    const view = render(<ComposerInConversation />);
    await openWith({ bodyHtml: "<p>ok</p>" });
    const editor = composerEditor();
    await waitFor(() => expect(getTemplatesForAccount).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, " /grazie");
    });
    await waitFor(() => expect(interpolateVariables).toHaveBeenCalledTimes(1));
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      view.unmount();
      await waitFor(() => expect(editor.isDestroyed).toBe(true));

      fill("<p>Grazie mille.</p>");
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("does not let the message be sent, or scheduled, as it is", async () => {
    const call = await startRewrite();
    await arrive(call, "Ciao");

    expect(screen.getByRole("button", { name: "Invia" })).toBeDisabled();
    expect(screen.getByTitle("Programma invio")).toBeDisabled();

    await finish(call, "Ciao Mario.");
    expect(screen.getByRole("button", { name: "Invia" })).toBeEnabled();
  });

  /** A reply with a line of the user's above the quoted message and one below it; the one above is being rewritten. */
  async function rewriteAboveTheQuote() {
    const opened = `<p>ciao mario ti scrivo per il preventivo</p>${replyQuote()}<p>a presto</p>`;
    render(<ComposerInConversation />);
    await openWith({ mode: "reply", threadId: "t-1", subject: "Re: Preventivo", bodyHtml: opened });
    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    fireEvent.click(screen.getByRole("button", { name: "Accorcia" }));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));
    expect(calls[0]!.args[0]).toBe("ciao mario ti scrivo per il preventivo");
    await arrive(calls[0]!, "Ciao Mario, il prev");
    // The user goes on writing below while the text arrives.
    act(() => {
      const editor = composerEditor();
      editor.commands.insertContentAt(positionOf(editor, "a presto"), "grazie e ");
    });
    expect(body().startsWith("<p>Ciao Mario, il prev</p>")).toBe(true);
    expect(body().endsWith("<p>grazie e a presto</p>")).toBe(true);
    return opened;
  }

  it("keeps what the user types elsewhere out of the store until the job ends, then saves it with the text", async () => {
    const opened = await rewriteAboveTheQuote();
    // Half a sentence of the AI's is not something to save.
    expect(useComposerStore.getState().bodyHtml).toBe(opened);

    await finish(calls[0]!, "Ciao Mario, il preventivo?");

    const saved = useComposerStore.getState().bodyHtml;
    expect(saved).toBe(body());
    expect(saved.startsWith("<p>Ciao Mario, il preventivo?</p>")).toBe(true);
    expect(saved.endsWith("<p>grazie e a presto</p>")).toBe(true);
    expect(saved).toContain("Ciao, ci vediamo lunedì?");
  });

  it("saves what the user typed elsewhere when the job is stopped", async () => {
    await rewriteAboveTheQuote();

    fireEvent.click(barButton("Annulla"));

    const saved = useComposerStore.getState().bodyHtml;
    expect(saved).toBe(body());
    expect(saved.startsWith("<p>ciao mario ti scrivo per il preventivo</p>")).toBe(true);
    expect(saved.endsWith("<p>grazie e a presto</p>")).toBe(true);
  });

  it("stops on Escape, puts the text back and leaves the composer open", async () => {
    const closing = vi.fn();
    window.addEventListener("keydown", closing);
    const call = await startRewrite();
    await arrive(call, "Ciao Ma");
    expect(body()).toBe("<p>Ciao Ma</p>");

    fireEvent.keyDown(composerEditor().view.dom, { key: "Escape" });

    expect(body()).toBe("<p>ciao mario ti scrivo per il preventivo</p>");
    expect(call.options.signal?.aborted).toBe(true);
    expect(useComposerStore.getState().isOpen).toBe(true);
    // The app's own Escape, which closes the composer, never hears the key.
    expect(closing).not.toHaveBeenCalled();
    expect(screen.queryByTestId("ai-review-bar")).toBeNull();
    window.removeEventListener("keydown", closing);
  });

  it("stops, and puts the text back, when the composer is closed", async () => {
    const call = await startRewrite();
    await arrive(call, "Ciao Ma");
    const editor = composerEditor();

    act(() => useComposerStore.getState().closeComposer());

    expect(call.options.signal?.aborted).toBe(true);
    expect(editor.getHTML()).toBe("<p>ciao mario ti scrivo per il preventivo</p>");
  });
});

describe("Composer: after a model has written", () => {
  async function rewritten() {
    render(<ComposerInConversation />);
    await openWith({ bodyHtml: "<p>ciao mario ti scrivo per il preventivo</p>" });
    act(() => selectText(composerEditor(), "ti scrivo per il preventivo"));
    act(() => composerEditor().storage.aiWriting.onShortcut?.());
    fireEvent.click(screen.getByRole("button", { name: "Accorcia" }));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));
    await finish(calls[0]!, "Ciao Mario, il preventivo?");
    expect(body()).toBe("<p>Ciao Mario, il preventivo?</p>");
  }

  it("«Annulla» puts the original back, in the editor and in the store", async () => {
    await rewritten();

    fireEvent.click(barButton("Annulla"));

    expect(body()).toBe("<p>ciao mario ti scrivo per il preventivo</p>");
    expect(useComposerStore.getState().bodyHtml).toBe("<p>ciao mario ti scrivo per il preventivo</p>");
    expect(screen.queryByTestId("ai-review-bar")).toBeNull();
  });

  it("one undo puts the original back, and the store follows", async () => {
    await rewritten();

    act(() => {
      composerEditor().commands.undo();
    });

    expect(body()).toBe("<p>ciao mario ti scrivo per il preventivo</p>");
    expect(useComposerStore.getState().bodyHtml).toBe("<p>ciao mario ti scrivo per il preventivo</p>");
    expect(screen.queryByTestId("ai-review-bar")).toBeNull();
  });

  it("Escape puts the original back, as «Annulla» does, and leaves the composer open", async () => {
    await rewritten();
    const closing = vi.fn();
    window.addEventListener("keydown", closing);

    fireEvent.keyDown(composerEditor().view.dom, { key: "Escape" });

    expect(body()).toBe("<p>ciao mario ti scrivo per il preventivo</p>");
    expect(useComposerStore.getState().bodyHtml).toBe("<p>ciao mario ti scrivo per il preventivo</p>");
    expect(useComposerStore.getState().isOpen).toBe(true);
    expect(closing).not.toHaveBeenCalled();
    expect(screen.queryByTestId("ai-review-bar")).toBeNull();
    window.removeEventListener("keydown", closing);
  });

  it("«Tieni» keeps it and takes the bar away", async () => {
    await rewritten();

    fireEvent.click(barButton("Tieni"));

    expect(body()).toBe("<p>Ciao Mario, il preventivo?</p>");
    expect(useComposerStore.getState().bodyHtml).toBe("<p>Ciao Mario, il preventivo?</p>");
    expect(screen.queryByTestId("ai-review-bar")).toBeNull();
  });

  it("shows the reason, with «Riprova», when the model fails, and the text is as it was", async () => {
    const { AiError } = await import("@/services/ai/errors");
    render(<ComposerInConversation />);
    await openWith({ bodyHtml: "<p>ciao mario ti scrivo per il preventivo</p>" });
    fireEvent.click(screen.getByRole("button", { name: "Scrivi con l'AI" }));
    fireEvent.click(screen.getByRole("button", { name: "Migliora" }));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(1));
    await arrive(calls[0]!, "Ciao Ma");

    await act(async () => {
      calls[0]!.reject(new AiError("QUOTA_EXCEEDED"));
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });

    expect(body()).toBe("<p>ciao mario ti scrivo per il preventivo</p>");
    expect(useComposerStore.getState().bodyHtml).toBe("<p>ciao mario ti scrivo per il preventivo</p>");
    expect(screen.getByRole("alert")).toHaveTextContent("Hai raggiunto il limite di utilizzo di questo account.");

    fireEvent.click(barButton("Riprova"));
    await waitFor(() => expect(writing.rewriteText).toHaveBeenCalledTimes(2));
    await finish(calls[1]!, "Ciao Mario, ti scrivo per il preventivo.");

    expect(body()).toBe("<p>Ciao Mario, ti scrivo per il preventivo.</p>");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
