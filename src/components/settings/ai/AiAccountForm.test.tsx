import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/services/db/aiAccounts", () => ({
  createAiAccount: vi.fn(),
  updateAiAccount: vi.fn(),
}));

import { AiAccountForm } from "./AiAccountForm";
import { getAiAccountKind, type AiAccountKindDef } from "./accountKinds";
import { createAiAccount, updateAiAccount } from "@/services/db/aiAccounts";
import { createMockAiAccount, createMockAiAccountInfo as aiAccount } from "@/test/mocks";

const kind = (id: "claude" | "ollama" | "openai_compatible"): AiAccountKindDef => getAiAccountKind(id)!;

const localWithKey = aiAccount({
  id: "l1",
  kind: "openai_compatible",
  label: "Server di casa",
  baseUrl: "http://192.168.1.20:8080",
  hasSecret: true,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createAiAccount).mockImplementation(async (input) =>
    createMockAiAccount({ id: "new", kind: input.kind, label: input.label }),
  );
  vi.mocked(updateAiAccount).mockResolvedValue(undefined);
});

describe("AiAccountForm", () => {
  it("starts a new account from the kind's defaults", () => {
    render(<AiAccountForm def={kind("ollama")} account={null} onSaved={vi.fn()} onCancel={vi.fn()} />);

    expect(screen.getByLabelText("Nome")).toHaveValue("Ollama");
    expect(screen.getByLabelText("Indirizzo")).toHaveValue("http://localhost:11434");
    expect(screen.getByRole("button", { name: "Aggiungi" })).toBeInTheDocument();
  });

  it("creates the account with trimmed values and hands back its id and kind only", async () => {
    const onSaved = vi.fn();
    render(<AiAccountForm def={kind("claude")} account={null} onSaved={onSaved} onCancel={vi.fn()} />);

    fireEvent.change(screen.getByLabelText("Nome"), { target: { value: "  Claude personale " } });
    fireEvent.change(screen.getByLabelText("Chiave API"), { target: { value: " sk-ant-test " } });
    fireEvent.click(screen.getByRole("button", { name: "Aggiungi" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(createAiAccount).toHaveBeenCalledWith({
      kind: "claude",
      label: "Claude personale",
      baseUrl: null,
      secret: "sk-ant-test",
    });
    expect(onSaved).toHaveBeenCalledWith({ id: "new", kind: "claude" });
  });

  it("names the field that is missing as it is written on the form", async () => {
    render(<AiAccountForm def={kind("claude")} account={null} onSaved={vi.fn()} onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Aggiungi" }));
    expect(await screen.findByText("Compila il campo «Chiave API».")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Nome"), { target: { value: "  " } });
    fireEvent.click(screen.getByRole("button", { name: "Aggiungi" }));
    expect(await screen.findByText("Scrivi un nome per questo account.")).toBeInTheDocument();
    expect(createAiAccount).not.toHaveBeenCalled();
  });

  it("asks a local server for its address, and for no key", async () => {
    render(<AiAccountForm def={kind("openai_compatible")} account={null} onSaved={vi.fn()} onCancel={vi.fn()} />);

    fireEvent.change(screen.getByLabelText("Indirizzo"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Aggiungi" }));
    expect(await screen.findByText("Compila il campo «Indirizzo».")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Indirizzo"), { target: { value: "http://localhost:1234" } });
    fireEvent.click(screen.getByRole("button", { name: "Aggiungi" }));
    await waitFor(() =>
      expect(createAiAccount).toHaveBeenCalledWith({
        kind: "openai_compatible",
        label: "Server locale",
        baseUrl: "http://localhost:1234",
        secret: null,
      }),
    );
  });

  // Over plain http anyone on the way could read the key, and the mail.
  it("does not save a key for an address that is not protected, and warns about the mail", async () => {
    render(<AiAccountForm def={kind("openai_compatible")} account={null} onSaved={vi.fn()} onCancel={vi.fn()} />);
    const address = screen.getByLabelText("Indirizzo");

    expect(screen.queryByText(/Questo indirizzo non è protetto/)).toBeNull();
    fireEvent.change(address, { target: { value: "http://ai.example.com:8080" } });
    expect(screen.getByText(/Questo indirizzo non è protetto: la posta/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Chiave"), { target: { value: "chiave-finta" } });
    fireEvent.click(screen.getByRole("button", { name: "Aggiungi" }));
    expect(await screen.findByText(/la chiave potrebbe essere letta da altri/)).toBeInTheDocument();
    expect(createAiAccount).not.toHaveBeenCalled();

    fireEvent.change(address, { target: { value: "https://ai.example.com" } });
    expect(screen.queryByText(/Questo indirizzo non è protetto: la posta/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Aggiungi" }));
    await waitFor(() => expect(createAiAccount).toHaveBeenCalledTimes(1));
  });

  it("edits without ever having the saved key: an empty key field keeps it", async () => {
    const onSaved = vi.fn();
    render(<AiAccountForm def={kind("claude")} account={aiAccount()} onSaved={onSaved} onCancel={vi.fn()} />);

    const key = screen.getByLabelText("Chiave API");
    expect(key).toHaveValue("");
    expect(key).toHaveAttribute("placeholder", "Lascia vuoto per tenere quella salvata");
    // A key that the kind requires is replaced, never removed.
    expect(screen.queryByRole("button", { name: "Togli la chiave" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Salva" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: "a1", kind: "claude" }));
    expect(updateAiAccount).toHaveBeenCalledWith("a1", { label: "Claude" });
  });

  it("asks for the key again when the saved one is gone", async () => {
    render(
      <AiAccountForm def={kind("claude")} account={aiAccount({ hasSecret: false })} onSaved={vi.fn()} onCancel={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Salva" }));

    expect(await screen.findByText("Compila il campo «Chiave API».")).toBeInTheDocument();
    expect(updateAiAccount).not.toHaveBeenCalled();
  });

  // A server that asked for a key and no longer does: with the key still
  // sent, some servers refuse every request.
  it("removes the optional key of a local server on request", async () => {
    const onSaved = vi.fn();
    render(<AiAccountForm def={kind("openai_compatible")} account={localWithKey} onSaved={onSaved} onCancel={vi.fn()} />);

    expect(screen.getByText(/C'è una chiave salvata\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Togli la chiave" }));
    expect(screen.getByText(/La chiave salvata verrà tolta quando salvi\./)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Salva" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(updateAiAccount).toHaveBeenCalledWith("l1", {
      label: "Server di casa",
      baseUrl: "http://192.168.1.20:8080",
      secret: null,
    });
  });

  it("keeps the key when the removal is taken back, and replaces it when a new one is typed", async () => {
    render(<AiAccountForm def={kind("openai_compatible")} account={localWithKey} onSaved={vi.fn()} onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Togli la chiave" }));
    fireEvent.click(screen.getByRole("button", { name: "Tienila" }));
    fireEvent.click(screen.getByRole("button", { name: "Salva" }));
    await waitFor(() => expect(updateAiAccount).toHaveBeenCalledTimes(1));
    expect(updateAiAccount).toHaveBeenLastCalledWith("l1", { label: "Server di casa", baseUrl: "http://192.168.1.20:8080" });

    // Asking to remove it, then typing another one: the typed one wins.
    fireEvent.click(screen.getByRole("button", { name: "Togli la chiave" }));
    fireEvent.change(screen.getByLabelText("Chiave"), { target: { value: "nuova" } });
    fireEvent.click(screen.getByRole("button", { name: "Salva" }));
    await waitFor(() => expect(updateAiAccount).toHaveBeenCalledTimes(2));
    expect(updateAiAccount).toHaveBeenLastCalledWith("l1", {
      label: "Server di casa",
      baseUrl: "http://192.168.1.20:8080",
      secret: "nuova",
    });
  });

  it("does not send the saved key to another server unless told to", async () => {
    render(<AiAccountForm def={kind("openai_compatible")} account={localWithKey} onSaved={vi.fn()} onCancel={vi.fn()} />);
    const address = screen.getByLabelText("Indirizzo");

    // The same server, written otherwise.
    fireEvent.change(address, { target: { value: "192.168.1.20:8080/v1" } });
    expect(screen.queryByRole("button", { name: "usa la stessa chiave" })).toBeNull();

    fireEvent.change(address, { target: { value: "https://ai.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Salva" }));
    expect(await screen.findByText("L'indirizzo è cambiato: scegli cosa fare della chiave salvata.")).toBeInTheDocument();
    expect(updateAiAccount).not.toHaveBeenCalled();

    // The yes is for that address only.
    fireEvent.click(screen.getByRole("button", { name: "usa la stessa chiave" }));
    fireEvent.change(address, { target: { value: "https://altro.example.com" } });
    expect(screen.getByRole("button", { name: "usa la stessa chiave" })).toBeInTheDocument();
    fireEvent.change(address, { target: { value: "https://ai.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Salva" }));
    await waitFor(() =>
      expect(updateAiAccount).toHaveBeenCalledWith("l1", { label: "Server di casa", baseUrl: "https://ai.example.com" }),
    );
  });

  it("says when the mail leaves this computer", () => {
    render(<AiAccountForm def={kind("ollama")} account={null} onSaved={vi.fn()} onCancel={vi.fn()} />);
    const note = /Questo server non è su questo computer/;
    expect(screen.queryByText(note)).toBeNull();
    fireEvent.change(screen.getByLabelText("Indirizzo"), { target: { value: "http://192.168.1.20:11434" } });
    expect(screen.getByText(note)).toBeInTheDocument();
  });

  it("offers no removal when no key is saved", () => {
    render(
      <AiAccountForm
        def={kind("openai_compatible")}
        account={{ ...localWithKey, hasSecret: false }}
        onSaved={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: "Togli la chiave" })).toBeNull();
  });

  it("says so when saving fails, and can be cancelled", async () => {
    vi.mocked(updateAiAccount).mockRejectedValueOnce(new Error("disk full"));
    const onSaved = vi.fn();
    const onCancel = vi.fn();
    render(<AiAccountForm def={kind("claude")} account={aiAccount()} onSaved={onSaved} onCancel={onCancel} />);

    fireEvent.click(screen.getByRole("button", { name: "Salva" }));
    expect(await screen.findByText("Non sono riuscito a salvare l'account. Riprova.")).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Annulla" }));
    expect(onCancel).toHaveBeenCalled();
  });
});
