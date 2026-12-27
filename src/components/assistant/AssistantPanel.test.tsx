import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const { answerAssistant, openMailThread, closeMailThread, isThreadWindow } = vi.hoisted(() => ({
  answerAssistant: vi.fn(),
  openMailThread: vi.fn(),
  closeMailThread: vi.fn(),
  isThreadWindow: vi.fn(() => false),
}));

// Only the model is faked: the chat runner and the store are the real ones.
vi.mock("@/services/ai/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/ai/assistant")>()),
  answerAssistant,
}));
vi.mock("@/services/db/sendAsAliases", () => ({ getAliasesForAccount: vi.fn(async () => []) }));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(async () => null), setSetting: vi.fn(async () => {}) }));
vi.mock("./openMailThread", () => ({ openMailThread, closeMailThread, isThreadWindow }));

import type { AssistantAnswer, AssistantCallOptions, AssistantRequest, AssistantSource } from "@/services/ai/assistant";
import { AiError } from "@/services/ai/errors";
import { resetAssistantSessions } from "@/services/ai/assistantSession";
import { useAccountStore } from "@/stores/accountStore";
import { assistantChatKey, assistantTurns, resetAssistantStore, useAssistantStore } from "@/stores/assistantStore";
import { useUIStore } from "@/stores/uiStore";
import { createMockDbMessage } from "@/test/mocks";
import { AssistantPanel, resetAssistantPanelFocus } from "./AssistantPanel";

const MESSAGES = [createMockDbMessage({ id: "m1", thread_id: "t-1", account_id: "acc-1" })];

function answer(over: Partial<AssistantAnswer> = {}): AssistantAnswer {
  return {
    text: "Giulia manda un preventivo.",
    intent: "answer",
    sources: [],
    cited: [],
    searchedMailbox: false,
    servedBy: { label: "Claude", model: "m-1" },
    fallbackNote: null,
    ...over,
  };
}

function source(n: number): AssistantSource {
  return {
    n,
    accountId: "acc-1",
    threadId: `t-src-${n}`,
    messageId: `m-src-${n}`,
    subject: `Fattura ${n}`,
    from: "Giulia Bianchi <giulia@example.com>",
    date: new Date(2026, 9, n).getTime(),
    excerpt: "",
  };
}

/** A request the test settles by hand, to look at the panel while it is open. */
function pending() {
  const calls: { req: AssistantRequest; options: AssistantCallOptions }[] = [];
  let resolve!: (value: AssistantAnswer) => void;
  answerAssistant.mockImplementation((req: AssistantRequest, options: AssistantCallOptions) => {
    calls.push({ req, options });
    return new Promise<AssistantAnswer>((res, rej) => {
      resolve = res;
      options.signal?.addEventListener("abort", () => rej(new AiError("ABORTED")));
    });
  });
  return { calls, resolve: (value: AssistantAnswer) => resolve(value) };
}

const onClose = vi.fn();
const onUseDraft = vi.fn<(text: string) => string | null>(() => null);

function renderPanel(threadId: string | null = "t-1") {
  return render(
    <AssistantPanel
      accountId="acc-1"
      threadId={threadId}
      messages={threadId ? MESSAGES : undefined}
      onClose={onClose}
      onUseDraft={onUseDraft}
    />,
  );
}

const input = () => screen.getByRole("textbox", { name: "Domanda per l'assistente" }) as HTMLTextAreaElement;
const turnsOf = (threadId: string | null = "t-1") =>
  assistantTurns(useAssistantStore.getState(), assistantChatKey("acc-1", threadId));

async function ask(question: string) {
  fireEvent.change(input(), { target: { value: question } });
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(answerAssistant).toHaveBeenCalled());
}

beforeEach(() => {
  vi.clearAllMocks();
  resetAssistantSessions();
  resetAssistantStore();
  resetAssistantPanelFocus();
  useUIStore.setState({ assistantFocusRequest: 0, sidePanelFront: "tasks" });
  useAccountStore.setState({
    accounts: [{ id: "acc-1", email: "federico@example.com", displayName: "Federico Rossi", avatarUrl: null, isActive: true }],
    activeAccountId: "acc-1",
  });
  answerAssistant.mockResolvedValue(answer());
  openMailThread.mockResolvedValue(true);
  isThreadWindow.mockReturnValue(false);
  onUseDraft.mockReturnValue(null);
});

describe("an empty chat", () => {
  it("offers the four suggestions, and asks the one that is clicked", async () => {
    renderPanel();
    for (const label of ["Riassumi", "Cosa mi viene chiesto?", "Prepara una risposta", "Trova email collegate"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("button", { name: "Cosa mi viene chiesto?" }));
    await waitFor(() => expect(answerAssistant).toHaveBeenCalledTimes(1));
    const req = answerAssistant.mock.calls[0]?.[0] as AssistantRequest;
    expect(req).toMatchObject({ question: "Cosa mi viene chiesto?", accountId: "acc-1", threadId: "t-1", messages: MESSAGES });
    // The suggestions go away once the chat has started.
    expect(screen.queryByRole("button", { name: "Riassumi" })).toBeNull();
  });

  it("has no suggestions with no conversation open, and says where it looks", () => {
    renderPanel(null);
    expect(screen.queryByRole("button", { name: "Riassumi" })).toBeNull();
    expect(screen.getByText(/chiedi qualcosa sulla posta di federico@example.com/i)).toBeInTheDocument();
  });
});

describe("the input", () => {
  it("sends with Enter and clears itself; Shift+Enter only goes to a new line", async () => {
    renderPanel();
    fireEvent.change(input(), { target: { value: "Quanto costa?" } });
    fireEvent.keyDown(input(), { key: "Enter", shiftKey: true });
    expect(answerAssistant).not.toHaveBeenCalled();
    expect(input().value).toBe("Quanto costa?");

    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(answerAssistant).toHaveBeenCalledTimes(1));
    expect((answerAssistant.mock.calls[0]?.[0] as AssistantRequest).question).toBe("Quanto costa?");
    expect(input().value).toBe("");
  });

  it("sends nothing empty, and its button stays off", () => {
    renderPanel();
    expect(screen.getByRole("button", { name: "Invia la domanda" })).toBeDisabled();
    fireEvent.change(input(), { target: { value: "   " } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(screen.getByRole("button", { name: "Invia la domanda" })).toBeDisabled();
    expect(answerAssistant).not.toHaveBeenCalled();
  });

  it("sends with its button too", async () => {
    renderPanel();
    fireEvent.change(input(), { target: { value: "Riassumi in breve" } });
    fireEvent.click(screen.getByRole("button", { name: "Invia la domanda" }));
    await waitFor(() => expect(answerAssistant).toHaveBeenCalledTimes(1));
  });

  it("lets go of the focus with Escape, without sending", () => {
    renderPanel();
    input().focus();
    fireEvent.change(input(), { target: { value: "Riassumi" } });
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(document.activeElement).not.toBe(input());
    expect(input().value).toBe("Riassumi");
    expect(answerAssistant).not.toHaveBeenCalled();
  });

  // The inline reply listens on the window: Ctrl+Enter sends its mail, Escape empties it.
  it.each([
    ["Enter", {}],
    ["Enter", { ctrlKey: true }],
    ["Enter", { metaKey: true }],
    ["Enter", { shiftKey: true }],
    ["Escape", {}],
  ])("keeps %s %o to itself: nothing listening on the window hears it", (key, modifiers) => {
    const heard = vi.fn();
    window.addEventListener("keydown", heard);
    try {
      renderPanel();
      fireEvent.change(input(), { target: { value: "Riassumi" } });
      fireEvent.keyDown(input(), { key, ...modifiers });
      expect(heard).not.toHaveBeenCalled();
      // Any other key still reaches the app.
      fireEvent.keyDown(input(), { key: "a" });
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", heard);
    }
  });

  it("keeps what was typed and not sent when the panel is rebuilt, each chat its own", () => {
    const first = renderPanel("t-1");
    fireEvent.change(input(), { target: { value: "Quanto costa il" } });
    first.unmount();

    const second = renderPanel("t-2");
    expect(input().value).toBe("");
    second.unmount();

    renderPanel("t-1");
    expect(input().value).toBe("Quanto costa il");
  });

  it("forgets the text once it is sent", async () => {
    const first = renderPanel();
    await ask("Quanto costa?");
    await screen.findByText("Giulia manda un preventivo.");
    first.unmount();
    renderPanel();
    expect(input().value).toBe("");
  });

  it("takes the focus when the assistant is asked for, not when the panel is merely rebuilt", () => {
    const first = renderPanel();
    expect(document.activeElement).not.toBe(input());
    act(() => useUIStore.setState({ assistantFocusRequest: 1 }));
    expect(document.activeElement).toBe(input());

    // Another conversation is opened: the panel is built again.
    first.unmount();
    renderPanel("t-2");
    expect(document.activeElement).not.toBe(input());
  });
});

describe("an answer", () => {
  it("shows what is happening, then the text as it arrives, then what can be done with it", async () => {
    const request = pending();
    renderPanel();
    await ask("Riassumi");

    // The question is there at once, with a way to stop.
    expect(screen.getByText("Riassumi")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Interrompi" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Invia la domanda" })).toBeNull();

    const { options } = request.calls[0]!;
    act(() => options.onPhase?.("reading"));
    expect(screen.getByRole("status")).toHaveTextContent("Leggo la conversazione…");
    act(() => options.onPhase?.("searching"));
    expect(screen.getByRole("status")).toHaveTextContent("Cerco nella posta…");

    act(() => {
      options.onPhase?.("writing");
      options.onDelta?.("Giulia manda ");
    });
    expect(screen.getByText("Giulia manda")).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    // Marked as written by the AI from its first words; nothing to copy or redo while it is being written.
    expect(screen.getByText(/AI · può contenere errori/)).toHaveAttribute("title", "Generato dall'AI: può contenere errori");
    expect(screen.queryByRole("button", { name: "Rigenera" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copia" })).toBeNull();

    // Another model takes over: the text shown so far is discarded, and its mark with it.
    act(() => options.onRestart?.());
    expect(screen.queryByText("Giulia manda")).toBeNull();
    expect(screen.queryByText(/può contenere errori/)).toBeNull();

    await act(async () => request.resolve(answer({ text: "Giulia manda un **preventivo**." })));

    expect(screen.getByText("preventivo").tagName).toBe("STRONG");
    const mark = screen.getByText(/AI · può contenere errori/);
    expect(mark).toHaveAttribute("title", "Generato dall'AI: può contenere errori");
    expect(screen.getByRole("button", { name: "Copia" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rigenera" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Invia la domanda" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Interrompi" })).toBeNull();
  });

  it("copies the answer", async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    renderPanel();
    await ask("Riassumi");
    fireEvent.click(await screen.findByRole("button", { name: "Copia" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Giulia manda un preventivo."));
    expect(await screen.findByRole("button", { name: "Copiato" })).toBeInTheDocument();
  });

  it("says which model answered when the first one did not", async () => {
    answerAssistant.mockResolvedValue(answer({ fallbackNote: "Ha risposto ChatGPT · gpt perché Claude non era disponibile" }));
    renderPanel();
    await ask("Riassumi");
    expect(await screen.findByText("Ha risposto ChatGPT · gpt perché Claude non era disponibile")).toBeInTheDocument();
  });

  it("never renders what the model wrote as markup", async () => {
    answerAssistant.mockResolvedValue(answer({ text: '<img src=x onerror="alert(1)"> ciao' }));
    const { container } = renderPanel();
    await ask("Riassumi");
    expect(await screen.findByText(/ciao/)).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("the focus after a click on one of its buttons", () => {
  // The button clicked goes away with the click: with the focus on the page,
  // the next letters typed would be the mail shortcuts (e archives, c composes…).
  it("is in the input after a suggestion", async () => {
    const request = pending();
    renderPanel();
    const chip = screen.getByRole("button", { name: "Riassumi" });
    chip.focus();
    fireEvent.click(chip);
    await waitFor(() => expect(request.calls).toHaveLength(1));
    expect(document.activeElement).toBe(input());
  });

  it("is in the input after stopping an answer", async () => {
    const request = pending();
    renderPanel();
    await ask("Riassumi");
    act(() => request.calls[0]!.options.onDelta?.("Giulia manda"));
    input().blur();
    const stop = screen.getByRole("button", { name: "Interrompi" });
    stop.focus();
    fireEvent.click(stop);
    await screen.findByText("Risposta interrotta.");
    expect(document.activeElement).toBe(input());
  });

  it("is in the input after \"Rigenera\"", async () => {
    renderPanel();
    await ask("Riassumi");
    const again = await screen.findByRole("button", { name: "Rigenera" });
    input().blur();
    again.focus();
    fireEvent.click(again);
    await waitFor(() => expect(answerAssistant).toHaveBeenCalledTimes(2));
    expect(document.activeElement).toBe(input());
  });

  it("is in the input after \"Riprova\"", async () => {
    answerAssistant.mockRejectedValueOnce(new AiError("NETWORK_ERROR"));
    renderPanel();
    await ask("Riassumi");
    const retry = within(await screen.findByRole("alert")).getByRole("button", { name: "Riprova" });
    input().blur();
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(answerAssistant).toHaveBeenCalledTimes(2));
    expect(document.activeElement).toBe(input());
  });

  it("is in the input after the chat is emptied", async () => {
    renderPanel();
    await ask("Riassumi");
    await screen.findByText("Giulia manda un preventivo.");
    input().blur();
    fireEvent.click(screen.getByRole("button", { name: "Svuota la chat" }));
    expect(document.activeElement).toBe(input());
  });
});

describe("stopping and asking again", () => {
  it("stops the answer, keeps what had arrived and offers to redo it", async () => {
    const request = pending();
    renderPanel();
    await ask("Riassumi");
    act(() => request.calls[0]!.options.onDelta?.("Giulia manda"));

    fireEvent.click(screen.getByRole("button", { name: "Interrompi" }));

    expect(request.calls[0]!.options.signal?.aborted).toBe(true);
    expect(await screen.findByText("Risposta interrotta.")).toBeInTheDocument();
    expect(screen.getByText("Giulia manda")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rigenera" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Invia la domanda" })).toBeInTheDocument();
    expect(turnsOf()[0]?.status).toBe("stopped");
  });

  it("replaces the last answer when it is regenerated", async () => {
    answerAssistant.mockResolvedValueOnce(answer({ text: "Prima versione." }));
    renderPanel();
    await ask("Riassumi");
    expect(await screen.findByText("Prima versione.")).toBeInTheDocument();

    answerAssistant.mockResolvedValueOnce(answer({ text: "Seconda versione." }));
    fireEvent.click(screen.getByRole("button", { name: "Rigenera" }));

    expect(await screen.findByText("Seconda versione.")).toBeInTheDocument();
    expect(screen.queryByText("Prima versione.")).toBeNull();
    expect(screen.getAllByTestId("assistant-turn")).toHaveLength(1);
    expect((answerAssistant.mock.calls[1]?.[0] as AssistantRequest).question).toBe("Riassumi");
  });

  it("offers to regenerate only the last answer", async () => {
    answerAssistant.mockResolvedValueOnce(answer({ text: "Uno." })).mockResolvedValueOnce(answer({ text: "Due." }));
    renderPanel();
    await ask("Prima");
    await screen.findByText("Uno.");
    await ask("Seconda");
    await screen.findByText("Due.");
    expect(screen.getAllByRole("button", { name: "Rigenera" })).toHaveLength(1);
    expect(screen.getAllByText(/AI · può contenere errori/)).toHaveLength(2);
  });

  it("shows an error in Italian with a way to retry", async () => {
    answerAssistant.mockRejectedValueOnce(new AiError("NETWORK_ERROR", undefined, "ECONNREFUSED 10.0.0.1"));
    renderPanel();
    await ask("Riassumi");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Il servizio AI non è raggiungibile. Controlla la connessione.");
    expect(alert).not.toHaveTextContent("ECONNREFUSED");
    expect(within(alert).queryByRole("button", { name: "Apri le impostazioni AI" })).toBeNull();
    expect(screen.queryByText(/può contenere errori/)).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Riprova" }));
    expect(await screen.findByText("Giulia manda un preventivo.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(answerAssistant).toHaveBeenCalledTimes(2);
  });
});

it("offers the AI settings when an error is put right there", async () => {
  answerAssistant.mockRejectedValueOnce(new AiError("AUTH_ERROR"));
  renderPanel();
  await ask("Riassumi");
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByRole("button", { name: "Apri le impostazioni AI" })).toBeInTheDocument();
});

describe("sources", () => {
  const sources = [source(1), source(2), source(3)];

  it("shows the cited sources as chips, in the order they are cited, and opens the one clicked", async () => {
    answerAssistant.mockResolvedValue(
      answer({ text: "L'ultima è di ottobre [3]. Prima ce n'era un'altra [1].", sources, cited: [3, 1], searchedMailbox: true }),
    );
    renderPanel();
    await ask("Ci sono altre fatture?");

    expect(await screen.findByText("Fonti")).toBeInTheDocument();
    const chips = screen.getAllByRole("button", { name: /^Apri: / });
    expect(chips.map((c) => c.getAttribute("title"))).toEqual(["Apri: Fattura 3", "Apri: Fattura 1"]);
    expect(chips[0]).toHaveTextContent("Giulia Bianchi");
    expect(chips[0]).not.toHaveTextContent("giulia@example.com");

    fireEvent.click(chips[0]!);
    await waitFor(() => expect(openMailThread).toHaveBeenCalledWith("acc-1", "t-src-3"));
  });

  it("opens the source from the number in the text too", async () => {
    answerAssistant.mockResolvedValue(answer({ text: "Vedi la fattura [2].", sources, cited: [2], searchedMailbox: true }));
    renderPanel();
    await ask("Ci sono altre fatture?");
    fireEvent.click(await screen.findByRole("button", { name: "Apri la fonte 2: Fattura 2" }));
    await waitFor(() => expect(openMailThread).toHaveBeenCalledWith("acc-1", "t-src-2"));
  });

  it("lists the mail it read when the answer cites none of it", async () => {
    answerAssistant.mockResolvedValue(answer({ text: "Non trovo la risposta.", sources, cited: [], searchedMailbox: true }));
    renderPanel();
    await ask("Ci sono altre fatture?");
    expect(await screen.findByText("Email consultate")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Apri: / })).toHaveLength(3);
  });

  it("shows no chips for an answer from the conversation alone", async () => {
    renderPanel();
    await ask("Riassumi");
    await screen.findByText("Giulia manda un preventivo.");
    expect(screen.queryByText("Fonti")).toBeNull();
    expect(screen.queryByText("Email consultate")).toBeNull();
  });

  it("says so when the conversation of a source is no longer there", async () => {
    openMailThread.mockResolvedValue(false);
    answerAssistant.mockResolvedValue(answer({ text: "Vedi [1].", sources, cited: [1], searchedMailbox: true }));
    renderPanel();
    await ask("Ci sono altre fatture?");
    fireEvent.click(await screen.findByRole("button", { name: "Apri: Fattura 1" }));
    expect(await screen.findByText("Non trovo più questa conversazione.")).toBeInTheDocument();
  });
});

describe("a draft of a reply", () => {
  const DRAFT = "Gentile Giulia,\n\nconfermo il preventivo.\n\nFederico";

  it("stands in its own block and is handed to the reply editor on request, never sent", async () => {
    answerAssistant.mockResolvedValue(answer({ text: DRAFT, intent: "draft" }));
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Prepara una risposta" }));

    const block = await screen.findByTestId("assistant-draft");
    expect(within(block).getByText("Bozza di risposta")).toBeInTheDocument();
    expect(block).toHaveTextContent("confermo il preventivo.");
    expect((answerAssistant.mock.calls[0]?.[0] as AssistantRequest).intent).toBe("draft");
    // Nothing is handed over until the user asks.
    expect(onUseDraft).not.toHaveBeenCalled();

    fireEvent.click(within(block).getByRole("button", { name: "Usa come risposta" }));
    expect(onUseDraft).toHaveBeenCalledTimes(1);
    expect(onUseDraft).toHaveBeenCalledWith(DRAFT);
    expect(screen.getByText(/AI · può contenere errori/)).toBeInTheDocument();
  });

  it("says why when the draft cannot be used, and stops saying it once it can", async () => {
    onUseDraft.mockReturnValueOnce("Stai già scrivendo un messaggio.");
    answerAssistant.mockResolvedValue(answer({ text: DRAFT, intent: "draft" }));
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Prepara una risposta" }));
    const block = await screen.findByTestId("assistant-draft");

    fireEvent.click(within(block).getByRole("button", { name: "Usa come risposta" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Stai già scrivendo un messaggio.");

    fireEvent.click(within(block).getByRole("button", { name: "Usa come risposta" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onUseDraft).toHaveBeenCalledTimes(2);
  });

  it("copies the draft from its block", async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    answerAssistant.mockResolvedValue(answer({ text: DRAFT, intent: "draft" }));
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Prepara una risposta" }));
    const block = await screen.findByTestId("assistant-draft");
    fireEvent.click(within(block).getByRole("button", { name: "Copia" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(DRAFT));
    // One way to copy it, not two.
    expect(screen.getAllByRole("button", { name: /^Copia/ })).toHaveLength(1);
  });

  it("shows the draft as plain text, whatever it contains", async () => {
    answerAssistant.mockResolvedValue(answer({ text: "Ciao **Giulia** <b>x</b> [1]", intent: "draft" }));
    const { container } = renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Prepara una risposta" }));
    const block = await screen.findByTestId("assistant-draft");
    expect(block).toHaveTextContent("Ciao **Giulia** <b>x</b> [1]");
    expect(container.querySelector("b")).toBeNull();
  });

  it("has no buttons while it is being written", async () => {
    const request = pending();
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Prepara una risposta" }));
    await waitFor(() => expect(request.calls).toHaveLength(1));
    act(() => request.calls[0]!.options.onDelta?.("Gentile Giulia,"));
    const block = screen.getByTestId("assistant-draft");
    expect(within(block).queryByRole("button", { name: "Usa come risposta" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Interrompi" }));
    await screen.findByText("Risposta interrotta.");
    expect(within(screen.getByTestId("assistant-draft")).queryByRole("button", { name: "Usa come risposta" })).toBeNull();
  });
});

describe("the chat of each conversation", () => {
  it("is still there when the panel is rebuilt, and each conversation has its own", async () => {
    answerAssistant.mockResolvedValueOnce(answer({ text: "Risposta della prima." }));
    const first = renderPanel("t-1");
    await ask("Domanda sulla prima");
    await screen.findByText("Risposta della prima.");
    first.unmount();

    // Another conversation: an empty chat, with the suggestions.
    const second = renderPanel("t-2");
    expect(screen.queryByText("Risposta della prima.")).toBeNull();
    expect(screen.getByRole("button", { name: "Riassumi" })).toBeInTheDocument();
    second.unmount();

    // Back to the first: its chat is as it was left.
    renderPanel("t-1");
    expect(screen.getByText("Domanda sulla prima")).toBeInTheDocument();
    expect(screen.getByText("Risposta della prima.")).toBeInTheDocument();
  });

  it("goes on receiving an answer while another conversation is shown", async () => {
    const request = pending();
    const first = renderPanel("t-1");
    await ask("Riassumi");
    first.unmount();
    const second = renderPanel("t-2");
    await act(async () => request.resolve(answer({ text: "Arrivata dopo." })));
    expect(screen.queryByText("Arrivata dopo.")).toBeNull();
    second.unmount();

    renderPanel("t-1");
    expect(screen.getByText("Arrivata dopo.")).toBeInTheDocument();
  });

  // Closing the panel is not "stop": the answer asked for is still wanted.
  it("goes on writing an answer while the panel is closed, and shows it whole when it is opened again", async () => {
    const request = pending();
    const open = renderPanel("t-1");
    await ask("Riassumi");
    act(() => request.calls[0]!.options.onDelta?.("Giulia manda "));
    open.unmount();

    expect(request.calls[0]!.options.signal?.aborted).toBe(false);
    act(() => request.calls[0]!.options.onDelta?.("un preventivo"));
    expect(turnsOf()[0]).toMatchObject({ status: "working", answer: "Giulia manda un preventivo" });

    // Opened again while it is still being written: the text so far, and the way to stop it.
    const again = renderPanel("t-1");
    expect(screen.getByText("Giulia manda un preventivo")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Interrompi" })).toBeInTheDocument();
    again.unmount();

    await act(async () => request.resolve(answer({ text: "Giulia manda un preventivo di 4.200 euro." })));
    renderPanel("t-1");
    expect(screen.getByText("Giulia manda un preventivo di 4.200 euro.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rigenera" })).toBeInTheDocument();
    expect(answerAssistant).toHaveBeenCalledTimes(1);
  });

  it("is emptied on request, stopping what is on its way", async () => {
    const request = pending();
    renderPanel();
    await ask("Riassumi");
    fireEvent.click(screen.getByRole("button", { name: "Svuota la chat" }));
    expect(request.calls[0]!.options.signal?.aborted).toBe(true);
    expect(turnsOf()).toEqual([]);
    expect(screen.getByRole("button", { name: "Riassumi" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Svuota la chat" })).toBeNull();
  });

  it("closes with its button", () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Chiudi l'assistente" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("the way back from a source that was opened", () => {
  const sources = [source(1), source(2), source(3)];
  const found = () => answer({ text: "Sono tre [1] [2] [3].", sources, cited: [1, 2, 3], searchedMailbox: true });
  const trail = () => useAssistantStore.getState().trail;

  /** Asks in the chat of `from`, opens the source `n` and shows what the reading pane then shows: that conversation. */
  async function openSourceFrom(from: string | null, n: number) {
    answerAssistant.mockResolvedValue(found());
    const origin = renderPanel(from);
    await ask("Ci sono altre fatture?");
    fireEvent.click(await screen.findByRole("button", { name: `Apri: Fattura ${n}` }));
    await waitFor(() => expect(openMailThread).toHaveBeenCalledWith("acc-1", `t-src-${n}`));
    origin.unmount();
    openMailThread.mockClear();
    return renderPanel(`t-src-${n}`);
  }

  it("is offered in the chat of the conversation that was opened, with the other mail of that answer", async () => {
    await openSourceFrom("t-1", 2);

    const strip = screen.getByTestId("assistant-came-from");
    expect(within(strip).getByRole("button", { name: "Torna alla risposta" })).toBeInTheDocument();
    // The assistant is the panel in front next to the conversation that opened.
    expect(useUIStore.getState().sidePanelFront).toBe("assistant");
    // The one that is open is marked, the others are one click away.
    expect(within(strip).getByRole("button", { name: "Aperta: Fattura 2" })).toBeDisabled();
    expect(within(strip).getByRole("button", { name: "Aperta: Fattura 2" })).toHaveAttribute("aria-current", "true");

    fireEvent.click(within(strip).getByRole("button", { name: "Apri: Fattura 3" }));
    await waitFor(() => expect(openMailThread).toHaveBeenCalledWith("acc-1", "t-src-3"));
    // Still the same answer to go back to.
    expect(trail()).toMatchObject({ from: { accountId: "acc-1", threadId: "t-1" }, at: { threadId: "t-src-3" } });
  });

  it("goes back to the conversation the answer is in, where the answer still is", async () => {
    const opened = await openSourceFrom("t-1", 2);
    fireEvent.click(screen.getByRole("button", { name: "Torna alla risposta" }));
    await waitFor(() => expect(openMailThread).toHaveBeenCalledWith("acc-1", "t-1"));
    expect(closeMailThread).not.toHaveBeenCalled();

    opened.unmount();
    renderPanel("t-1");
    expect(screen.getByText("Ci sono altre fatture?")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Apri: / })).toHaveLength(3);
    // Back at the answer, there is nowhere to go back to.
    expect(screen.queryByTestId("assistant-came-from")).toBeNull();
    expect(trail()).toBeNull();
  });

  it("goes back to the chat about the mailbox by closing the conversation", async () => {
    await openSourceFrom(null, 1);
    fireEvent.click(screen.getByRole("button", { name: "Torna alla risposta" }));
    expect(closeMailThread).toHaveBeenCalledTimes(1);
    expect(openMailThread).not.toHaveBeenCalled();
  });

  it("is not offered in a conversation the user opened from the list", async () => {
    const opened = await openSourceFrom("t-1", 2);
    opened.unmount();
    renderPanel("t-9");
    expect(screen.queryByTestId("assistant-came-from")).toBeNull();
    expect(trail()).toBeNull();
  });

  it("is not left behind when the source could not be opened", async () => {
    openMailThread.mockResolvedValue(false);
    answerAssistant.mockResolvedValue(found());
    renderPanel();
    await ask("Ci sono altre fatture?");
    fireEvent.click(await screen.findByRole("button", { name: "Apri: Fattura 1" }));
    expect(await screen.findByText("Non trovo più questa conversazione.")).toBeInTheDocument();
    expect(trail()).toBeNull();
  });

  it("is not left behind in the window of one conversation, where the source opens in a window of its own", async () => {
    isThreadWindow.mockReturnValue(true);
    answerAssistant.mockResolvedValue(found());
    renderPanel();
    await ask("Ci sono altre fatture?");
    fireEvent.click(await screen.findByRole("button", { name: "Apri: Fattura 1" }));
    await waitFor(() => expect(openMailThread).toHaveBeenCalledWith("acc-1", "t-src-1"));
    expect(trail()).toBeNull();
  });

  it("is not left behind by a source that is the conversation the chat is about", async () => {
    answerAssistant.mockResolvedValue(found());
    renderPanel("t-src-2");
    await ask("Ci sono altre fatture?");
    fireEvent.click(await screen.findByRole("button", { name: "Apri: Fattura 2" }));
    await waitFor(() => expect(openMailThread).toHaveBeenCalledWith("acc-1", "t-src-2"));
    expect(trail()).toBeNull();
    expect(screen.queryByTestId("assistant-came-from")).toBeNull();
  });

  it("goes when the chat it leads to is emptied", async () => {
    const opened = await openSourceFrom("t-1", 2);
    act(() => useAssistantStore.getState().clearChat(assistantChatKey("acc-1", "t-1")));
    expect(screen.queryByTestId("assistant-came-from")).toBeNull();
    opened.unmount();
  });

  it("shows only the way back when the answer had one mail", async () => {
    answerAssistant.mockResolvedValue(answer({ text: "Vedi [1].", sources: [source(1)], cited: [1], searchedMailbox: true }));
    const origin = renderPanel("t-1");
    await ask("Ci sono altre fatture?");
    fireEvent.click(await screen.findByRole("button", { name: "Apri: Fattura 1" }));
    await waitFor(() => expect(openMailThread).toHaveBeenCalled());
    origin.unmount();
    renderPanel("t-src-1");
    const strip = screen.getByTestId("assistant-came-from");
    expect(within(strip).getAllByRole("button")).toHaveLength(1);
  });
});

describe("the chat about the mailbox", () => {
  it("asks without a conversation and never offers to reply", async () => {
    answerAssistant.mockResolvedValue(answer({ text: "L'ultima bolletta è di 80 euro [1].", sources: [source(1)], cited: [1], searchedMailbox: true }));
    renderPanel(null);
    await ask("Quanto ho pagato l'ultima bolletta?");
    const req = answerAssistant.mock.calls[0]?.[0] as AssistantRequest;
    expect(req).toMatchObject({ threadId: null, accountId: "acc-1", intent: "answer" });
    expect(req.messages).toBeUndefined();
    expect(await screen.findByRole("button", { name: "Apri: Fattura 1" })).toBeInTheDocument();
    expect(turnsOf(null)).toHaveLength(1);
    expect(turnsOf("t-1")).toHaveLength(0);
  });
});
