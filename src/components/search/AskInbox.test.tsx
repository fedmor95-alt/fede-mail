import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/services/ai/askInbox", () => ({ askMyInbox: vi.fn() }));
vi.mock("@/router/navigate", () => ({ navigateToLabel: vi.fn(), navigateToSettings: vi.fn() }));

import { AskInbox } from "./AskInbox";
import { askMyInbox, type AskInboxResult } from "@/services/ai/askInbox";
import { navigateToLabel, navigateToSettings } from "@/router/navigate";
import { AiError } from "@/services/ai/errors";
import { useAccountStore } from "@/stores/accountStore";

const ANSWER: AskInboxResult = {
  answer: "Arriva il 12 marzo.",
  sourceMessages: [
    {
      messageId: "m7",
      accountId: "acc1",
      threadId: "t7",
      subject: "Spedizione ordine",
      from: "Corriere Espresso <info@corriere.example>",
      date: new Date(2026, 2, 10).getTime(),
    },
    { messageId: "m8", accountId: "acc1", threadId: "t8", subject: "", from: "ordini@amazon.example", date: 0 },
    { messageId: "m9", accountId: "acc1", threadId: "t9", subject: "Senza mittente", from: "", date: 0 },
  ],
  aiGenerated: true,
};

const onClose = vi.fn();

async function ask(question: string) {
  render(<AskInbox isOpen onClose={onClose} />);
  const input = screen.getByPlaceholderText("Fai una domanda sulle tue email...");
  fireEvent.change(input, { target: { value: question } });
  fireEvent.keyDown(input, { key: "Enter" });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(askMyInbox).mockResolvedValue(ANSWER);
  useAccountStore.setState({ activeAccountId: "acc1" });
});

describe("AskInbox", () => {
  it("asks about the active account's mail and shows the answer with the AI mark", async () => {
    await ask("  Quando arriva il pacco?  ");

    expect(await screen.findByText("Arriva il 12 marzo.")).toBeInTheDocument();
    expect(askMyInbox).toHaveBeenCalledWith("Quando arriva il pacco?", "acc1", { signal: expect.any(AbortSignal) });
    expect(screen.getByTitle("Generato dall'AI: può contenere errori")).toBeInTheDocument();
  });

  it("lists the sources by sender and subject", async () => {
    await ask("Quando arriva il pacco?");

    expect(await screen.findByText("Fonti (3)")).toBeInTheDocument();
    // The name alone when there is one, the address otherwise.
    expect(screen.getByText("Corriere Espresso")).toBeInTheDocument();
    expect(screen.getByText("Spedizione ordine")).toBeInTheDocument();
    expect(screen.getByText("ordini@amazon.example")).toBeInTheDocument();
    expect(screen.getByText("(nessun oggetto)")).toBeInTheDocument();
    expect(screen.getByText("Sconosciuto")).toBeInTheDocument();
  });

  it("opens the conversation of a source when it is clicked", async () => {
    await ask("Quando arriva il pacco?");

    fireEvent.click(await screen.findByText("Spedizione ordine"));

    expect(navigateToLabel).toHaveBeenCalledWith("all", { threadId: "t7" });
    expect(onClose).toHaveBeenCalled();
  });

  it("shows a plain sentence, without the AI mark, when no mail was found", async () => {
    vi.mocked(askMyInbox).mockResolvedValue({
      answer: "Non ho trovato email che parlano di questo. Prova con altre parole.",
      sourceMessages: [],
      aiGenerated: false,
    });

    await ask("bolletta idraulico");

    expect(await screen.findByText("Non ho trovato email che parlano di questo. Prova con altre parole.")).toBeInTheDocument();
    expect(screen.queryByTitle("Generato dall'AI: può contenere errori")).toBeNull();
    expect(screen.queryByText(/^Fonti/)).toBeNull();
  });

  it("shows an Italian sentence when the request fails", async () => {
    vi.mocked(askMyInbox).mockRejectedValue(new AiError("NOT_CONFIGURED"));

    await ask("Quando arriva il pacco?");

    expect(await screen.findByText("Fai un'altra domanda")).toBeInTheDocument();
    expect(screen.queryByTitle("Generato dall'AI: può contenere errori")).toBeNull();
    expect(screen.queryByText(/NOT_CONFIGURED/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Apri le impostazioni AI" }));
    expect(navigateToSettings).toHaveBeenCalledWith("ai");
    expect(onClose).toHaveBeenCalled();
  });

  it("does not send to the settings for a failure they cannot put right", async () => {
    vi.mocked(askMyInbox).mockRejectedValue(new AiError("NETWORK_ERROR"));
    await ask("Quando arriva il pacco?");

    expect(await screen.findByText("Fai un'altra domanda")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apri le impostazioni AI" })).toBeNull();
  });

  it("names its buttons, and can be stopped while it looks for the answer", async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(askMyInbox).mockImplementation((_question, _account, options) => {
      signal = options?.signal;
      return new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(new AiError("ABORTED"))),
      );
    });
    render(<AskInbox isOpen onClose={onClose} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Domanda sulle tue email" }), { target: { value: "Pacco?" } });
    fireEvent.click(screen.getByRole("button", { name: "Invia la domanda" }));

    fireEvent.click(await screen.findByRole("button", { name: "Interrompi" }));
    expect(signal?.aborted).toBe(true);
    expect(await screen.findByRole("button", { name: "Invia la domanda" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Chiudi" }));
    expect(onClose).toHaveBeenCalled();
  });
});
