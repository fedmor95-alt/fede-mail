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
  getAiAccountInfo: vi.fn(),
}));
vi.mock("@/services/ai/line", () => ({ removeAccountFromLines: vi.fn() }));

import { AiAccountsSection } from "./AiAccountsSection";
import { registerAiAccountKind, type AiAccountFormProps } from "./accountKinds";
import { createAiAccount, deleteAiAccount, getAiAccountInfo, updateAiAccount } from "@/services/db/aiAccounts";
import { removeAccountFromLines } from "@/services/ai/line";
import { createMockAiAccount, createMockAiAccountInfo as aiAccount } from "@/test/mocks";

// What the page is given: accounts without their keys.
const claude = aiAccount();
const gemini = aiAccount({ id: "g1", kind: "gemini", label: "Gemini lavoro", revision: "rg" });
const local = aiAccount({
  id: "l1",
  kind: "openai_compatible",
  label: "LM Studio",
  hasSecret: false,
  baseUrl: "http://localhost:1234",
  revision: "rl",
});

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
    checkAiAccount.mockImplementation(async (accountId: string) =>
      accountId === "l1" ? { ok: false, message: "Il servizio AI non è raggiungibile. Controlla la connessione." } : { ok: true },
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
    rerender(<AiAccountsSection accounts={[{ ...claude, revision: "r2" }, local]} onChanged={vi.fn()} />);
    await waitFor(() => expect(checkAiAccount).toHaveBeenCalledTimes(3));
    expect(checkAiAccount).toHaveBeenLastCalledWith("a1");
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

    checkAiAccount.mockResolvedValueOnce({ ok: true, warning: "Risponde, ma manca un modello." });
    fireEvent.click(screen.getByRole("button", { name: "Prova" }));
    expect(await screen.findByText("Risponde, ma manca un modello.")).toBeInTheDocument();
    expect(screen.queryByText("Funziona.")).toBeNull();
  });

  it("adds an account: kind, key, then both lines", async () => {
    const created = aiAccount({ id: "new", kind: "gemini", label: "Gemini" });
    vi.mocked(createAiAccount).mockResolvedValue(
      createMockAiAccount({ id: "new", kind: "gemini", label: "Gemini", secret: "AIza-test" }),
    );
    vi.mocked(getAiAccountInfo).mockResolvedValue(created);
    const onChanged = vi.fn();
    render(<AiAccountsSection accounts={[]} onChanged={onChanged} />);

    fireEvent.click(screen.getByRole("button", { name: "Aggiungi account" }));
    fireEvent.click(screen.getByText("Google Gemini"));
    expect(screen.getByLabelText("Nome")).toHaveValue("Gemini");

    // Without the key nothing is saved.
    fireEvent.click(screen.getByRole("button", { name: "Aggiungi" }));
    expect(await screen.findByText("Compila il campo «Chiave API».")).toBeInTheDocument();
    expect(createAiAccount).not.toHaveBeenCalled();

    const key = screen.getByLabelText("Chiave API");
    expect(key).toHaveAttribute("type", "password");
    fireEvent.change(key, { target: { value: " AIza-test " } });
    fireEvent.click(screen.getByRole("button", { name: "Aggiungi" }));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(createAiAccount).toHaveBeenCalledWith({ kind: "gemini", label: "Gemini", baseUrl: null, secret: "AIza-test" });
    // The lines get the account as the page may hold it: read again, without its key.
    expect(getAiAccountInfo).toHaveBeenCalledWith("new");
    expect(addAccountToLines).toHaveBeenCalledWith(created);
    expect(JSON.stringify(addAccountToLines.mock.calls)).not.toContain("AIza-test");
    expect(screen.queryByLabelText("Chiave API")).toBeNull();
  });

  it("offers the usual addresses for a local server and tells when a model must be chosen by hand", async () => {
    vi.mocked(createAiAccount).mockResolvedValue(
      createMockAiAccount({ id: "l1", kind: "openai_compatible", secret: null, baseUrl: "http://127.0.0.1:9090" }),
    );
    vi.mocked(getAiAccountInfo).mockResolvedValue(local);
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

  // The form used to be one component kept alive across accounts: what was
  // loaded for the first stayed in it and was saved onto the second.
  it("starts the form again from the other account's values when another account is opened", async () => {
    render(<AiAccountsSection accounts={[claude, gemini, local]} onChanged={vi.fn()} />);

    fireEvent.click(screen.getByLabelText("Modifica Claude"));
    fireEvent.change(screen.getByLabelText("Nome"), { target: { value: "Scritto per Claude" } });
    fireEvent.change(screen.getByLabelText("Chiave API"), { target: { value: "sk-typed-for-claude" } });

    fireEvent.click(screen.getByLabelText("Modifica Gemini lavoro"));
    expect(screen.getByLabelText("Nome")).toHaveValue("Gemini lavoro");
    expect(screen.getByLabelText("Chiave API")).toHaveValue("");

    fireEvent.click(screen.getByRole("button", { name: "Salva" }));
    await waitFor(() => expect(updateAiAccount).toHaveBeenCalledTimes(1));
    expect(updateAiAccount).toHaveBeenCalledWith("g1", { label: "Gemini lavoro" });
    expect(JSON.stringify(vi.mocked(updateAiAccount).mock.calls)).not.toContain("claude");
  });

  it("starts again also between two accounts of the same kind", () => {
    const other = aiAccount({ id: "l2", kind: "openai_compatible", label: "llama.cpp", hasSecret: true, baseUrl: "http://127.0.0.1:8080", revision: "r9" });
    render(<AiAccountsSection accounts={[local, other]} onChanged={vi.fn()} />);

    fireEvent.click(screen.getByLabelText("Modifica LM Studio"));
    expect(screen.getByLabelText("Indirizzo")).toHaveValue("http://localhost:1234");
    fireEvent.change(screen.getByLabelText("Indirizzo"), { target: { value: "http://sbagliato:1" } });

    fireEvent.click(screen.getByLabelText("Modifica llama.cpp"));
    expect(screen.getByLabelText("Nome")).toHaveValue("llama.cpp");
    expect(screen.getByLabelText("Indirizzo")).toHaveValue("http://127.0.0.1:8080");
  });

  it("closes the form of an account when that account is deleted", async () => {
    const onChanged = vi.fn();
    render(<AiAccountsSection accounts={[claude, gemini]} onChanged={onChanged} />);

    fireEvent.click(screen.getByLabelText("Modifica Claude"));
    expect(screen.getByLabelText("Nome")).toHaveValue("Claude");

    fireEvent.click(screen.getByLabelText("Elimina Claude"));
    const dialog = (await screen.findByText("Eliminare l'account?")).closest("div")!.parentElement!;
    fireEvent.click(within(dialog).getByRole("button", { name: "Elimina" }));

    await waitFor(() => expect(deleteAiAccount).toHaveBeenCalledWith("a1"));
    expect(screen.queryByLabelText("Nome")).toBeNull();
    expect(screen.queryByRole("button", { name: "Salva" })).toBeNull();
    expect(updateAiAccount).not.toHaveBeenCalled();
  });

  it("keeps the form of another account open when a different one is deleted", async () => {
    render(<AiAccountsSection accounts={[claude, gemini]} onChanged={vi.fn()} />);

    fireEvent.click(screen.getByLabelText("Modifica Gemini lavoro"));
    fireEvent.click(screen.getByLabelText("Elimina Claude"));
    const dialog = (await screen.findByText("Eliminare l'account?")).closest("div")!.parentElement!;
    fireEvent.click(within(dialog).getByRole("button", { name: "Elimina" }));

    await waitFor(() => expect(deleteAiAccount).toHaveBeenCalledWith("a1"));
    expect(screen.getByLabelText("Nome")).toHaveValue("Gemini lavoro");
  });

  it("closes the form when its account is gone from the list (deleted in another window)", async () => {
    const { rerender } = render(<AiAccountsSection accounts={[claude, gemini]} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByLabelText("Modifica Claude"));
    expect(screen.getByLabelText("Nome")).toBeInTheDocument();

    rerender(<AiAccountsSection accounts={[gemini]} onChanged={vi.fn()} />);

    await waitFor(() => expect(screen.queryByLabelText("Nome")).toBeNull());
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
    vi.mocked(getAiAccountInfo).mockResolvedValue(signedIn);
    function SignIn({ onSaved }: AiAccountFormProps) {
      // What createAiAccount gave the form: only its id and kind are asked of it.
      return <button onClick={() => onSaved(createMockAiAccount({ id: "c1", kind: "chatgpt" }))}>Accedi con ChatGPT</button>;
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
