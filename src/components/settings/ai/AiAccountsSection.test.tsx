import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const { checkAiAccount, addAccountToLines } = vi.hoisted(() => ({
  checkAiAccount: vi.fn(),
  addAccountToLines: vi.fn(),
}));

vi.mock("./accountCheck", () => ({ checkAiAccount }));
vi.mock("./lineDefaults", () => ({ addAccountToLines }));
vi.mock("@/services/db/aiAccounts", () => ({
  createAiAccount: vi.fn(),
  updateAiAccount: vi.fn(),
  deleteAiAccount: vi.fn(),
}));
vi.mock("@/services/ai/line", () => ({ removeAccountFromLines: vi.fn() }));

import { AiAccountsSection } from "./AiAccountsSection";
import { registerAiAccountKind, type AiAccountFormProps } from "./accountKinds";
import { createAiAccount, deleteAiAccount, updateAiAccount } from "@/services/db/aiAccounts";
import { removeAccountFromLines } from "@/services/ai/line";
import { createMockAiAccount as aiAccount } from "@/test/mocks";

const claude = aiAccount();
const local = aiAccount({ id: "l1", kind: "openai_compatible", label: "LM Studio", secret: null, baseUrl: "http://localhost:1234" });

beforeEach(() => {
  vi.clearAllMocks();
  checkAiAccount.mockResolvedValue({ ok: true });
  addAccountToLines.mockResolvedValue(true);
});

describe("AiAccountsSection", () => {
  it("says there is no account yet and offers to add one", () => {
    render(<AiAccountsSection accounts={[]} onChanged={vi.fn()} />);

    expect(screen.getByText("Nessun account AI")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Aggiungi account" })).toBeInTheDocument();
    expect(checkAiAccount).not.toHaveBeenCalled();
  });

  it("lists the accounts with their kind and checks each one once", async () => {
    checkAiAccount.mockImplementation(async (account: { id: string }) =>
      account.id === "l1" ? { ok: false, message: "Il servizio AI non è raggiungibile. Controlla la connessione." } : { ok: true },
    );
    const { rerender } = render(<AiAccountsSection accounts={[claude, local]} onChanged={vi.fn()} />);

    expect(screen.getByText("Claude (Anthropic)")).toBeInTheDocument();
    expect(screen.getByText("Server locale (LM Studio, llama.cpp, altri)")).toBeInTheDocument();
    expect(await screen.findByLabelText("Funziona")).toBeInTheDocument();
    expect(screen.getByLabelText("Non funziona")).toBeInTheDocument();
    expect(screen.getByText("Il servizio AI non è raggiungibile. Controlla la connessione.")).toBeInTheDocument();

    // A reload with the same accounts (new objects) does not check again.
    rerender(<AiAccountsSection accounts={[{ ...claude }, { ...local }]} onChanged={vi.fn()} />);
    await waitFor(() => expect(checkAiAccount).toHaveBeenCalledTimes(2));

    // A changed key does.
    rerender(<AiAccountsSection accounts={[{ ...claude, secret: "key-2" }, local]} onChanged={vi.fn()} />);
    await waitFor(() => expect(checkAiAccount).toHaveBeenCalledTimes(3));
  });

  it("tries an account on request and says how it went", async () => {
    render(<AiAccountsSection accounts={[claude]} onChanged={vi.fn()} />);
    await screen.findByLabelText("Funziona");
    expect(screen.queryByText("Funziona.")).toBeNull();

    checkAiAccount.mockResolvedValueOnce({ ok: false, message: "La chiave non è valida o è scaduta." });
    fireEvent.click(screen.getByRole("button", { name: "Prova" }));
    expect(await screen.findByText("La chiave non è valida o è scaduta.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Prova" }));
    expect(await screen.findByText("Funziona.")).toBeInTheDocument();
  });

  it("adds an account: kind, key, then both lines", async () => {
    const created = aiAccount({ id: "new", kind: "gemini", label: "Gemini", secret: "AIza-test" });
    vi.mocked(createAiAccount).mockResolvedValue(created);
    const onChanged = vi.fn();
    render(<AiAccountsSection accounts={[]} onChanged={onChanged} />);

    fireEvent.click(screen.getByRole("button", { name: "Aggiungi account" }));
    fireEvent.click(screen.getByText("Google Gemini"));
    expect(screen.getByLabelText("Nome")).toHaveValue("Gemini");

    // Without the key nothing is saved.
    fireEvent.click(screen.getByRole("button", { name: "Aggiungi" }));
    expect(await screen.findByText("Manca: chiave api.")).toBeInTheDocument();
    expect(createAiAccount).not.toHaveBeenCalled();

    const key = screen.getByLabelText("Chiave API");
    expect(key).toHaveAttribute("type", "password");
    fireEvent.change(key, { target: { value: " AIza-test " } });
    fireEvent.click(screen.getByRole("button", { name: "Aggiungi" }));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(createAiAccount).toHaveBeenCalledWith({ kind: "gemini", label: "Gemini", baseUrl: null, secret: "AIza-test" });
    expect(addAccountToLines).toHaveBeenCalledWith(created);
    expect(screen.queryByLabelText("Chiave API")).toBeNull();
  });

  it("offers the usual addresses for a local server and tells when a model must be chosen by hand", async () => {
    vi.mocked(createAiAccount).mockResolvedValue(local);
    addAccountToLines.mockResolvedValue(false);
    render(<AiAccountsSection accounts={[]} onChanged={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Aggiungi account" }));
    fireEvent.click(screen.getByText("Server locale (LM Studio, llama.cpp, altri)"));
    expect(screen.getByLabelText("Indirizzo")).toHaveValue("http://localhost:1234");

    fireEvent.click(screen.getByRole("button", { name: "llama.cpp" }));
    expect(screen.getByLabelText("Indirizzo")).toHaveValue("http://127.0.0.1:8080");
    fireEvent.change(screen.getByLabelText("Indirizzo"), { target: { value: "http://127.0.0.1:9090" } });
    fireEvent.click(screen.getByRole("button", { name: "Aggiungi" }));

    expect(
      await screen.findByText("Account aggiunto. Per usarlo, aggiungi un passo qui sotto e scegli il modello."),
    ).toBeInTheDocument();
    expect(createAiAccount).toHaveBeenCalledWith({
      kind: "openai_compatible",
      label: "Server locale",
      baseUrl: "http://127.0.0.1:9090",
      secret: null,
    });
  });

  it("edits an account without showing or losing its key", async () => {
    const onChanged = vi.fn();
    render(<AiAccountsSection accounts={[claude]} onChanged={onChanged} />);

    fireEvent.click(screen.getByLabelText("Modifica Claude"));
    const key = screen.getByLabelText("Chiave API");
    expect(key).toHaveValue("");
    expect(document.body.innerHTML).not.toContain("key-1");

    fireEvent.change(screen.getByLabelText("Nome"), { target: { value: "Claude lavoro" } });
    fireEvent.click(screen.getByRole("button", { name: "Salva" }));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(updateAiAccount).toHaveBeenCalledWith("a1", { label: "Claude lavoro" });
    expect(addAccountToLines).not.toHaveBeenCalled();
  });

  it("replaces the key when a new one is typed", async () => {
    render(<AiAccountsSection accounts={[claude]} onChanged={vi.fn()} />);

    fireEvent.click(screen.getByLabelText("Modifica Claude"));
    fireEvent.change(screen.getByLabelText("Chiave API"), { target: { value: "key-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Salva" }));

    await waitFor(() => expect(updateAiAccount).toHaveBeenCalledWith("a1", { label: "Claude", secret: "key-2" }));
  });

  it("deletes an account only after confirmation, taking it off both lines first", async () => {
    const onChanged = vi.fn();
    render(<AiAccountsSection accounts={[claude]} onChanged={onChanged} />);

    fireEvent.click(screen.getByLabelText("Elimina Claude"));
    const dialog = (await screen.findByText("Eliminare l'account?")).closest("div")!.parentElement!;
    expect(within(dialog).getByText(/«Claude» viene eliminato/)).toBeInTheDocument();
    expect(deleteAiAccount).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Elimina" }));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(removeAccountFromLines).toHaveBeenCalledWith("a1");
    expect(deleteAiAccount).toHaveBeenCalledWith("a1");
    expect(vi.mocked(removeAccountFromLines).mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(deleteAiAccount).mock.invocationCallOrder[0]!,
    );
  });

  it("keeps the account when the deletion is cancelled", async () => {
    render(<AiAccountsSection accounts={[claude]} onChanged={vi.fn()} />);

    fireEvent.click(screen.getByLabelText("Elimina Claude"));
    await screen.findByText("Eliminare l'account?");
    fireEvent.click(screen.getByRole("button", { name: "Annulla" }));

    expect(deleteAiAccount).not.toHaveBeenCalled();
    expect(removeAccountFromLines).not.toHaveBeenCalled();
  });

  it("uses a kind's own form when it brings one", async () => {
    const signedIn = aiAccount({ id: "c1", kind: "chatgpt", label: "ChatGPT" });
    function SignIn({ onSaved }: AiAccountFormProps) {
      return <button onClick={() => onSaved(signedIn)}>Accedi con ChatGPT</button>;
    }
    registerAiAccountKind({
      kind: "chatgpt",
      label: "ChatGPT",
      description: "Con il tuo abbonamento.",
      fields: [],
      defaults: { label: "ChatGPT" },
      freeTextModel: true,
      joinsBackgroundLine: false,
      component: SignIn,
    });
    const onChanged = vi.fn();
    render(<AiAccountsSection accounts={[]} onChanged={onChanged} />);

    fireEvent.click(screen.getByRole("button", { name: "Aggiungi account" }));
    fireEvent.click(screen.getByText("Con il tuo abbonamento."));
    expect(screen.queryByLabelText("Nome")).toBeNull();
    fireEvent.click(screen.getByText("Accedi con ChatGPT"));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(addAccountToLines).toHaveBeenCalledWith(signedIn);
    expect(createAiAccount).not.toHaveBeenCalled();
  });
});
