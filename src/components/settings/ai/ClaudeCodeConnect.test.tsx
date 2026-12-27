import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockAiAccount } from "@/test/mocks";

const { invoke, openUrl, createAiAccount } = vi.hoisted(() => ({
  invoke: vi.fn(),
  openUrl: vi.fn(async () => {}),
  createAiAccount: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("@/services/db/aiAccounts", async (original) => ({
  ...(await original<typeof import("@/services/db/aiAccounts")>()),
  createAiAccount,
}));

import { ClaudeCodeConnect, ClaudeCodeRow } from "./ClaudeCodeConnect";

const existing = { ...createMockAiAccount({ id: "p1", kind: "claude_code" }), hasSecret: false, revision: "r" };
let status = { installed: true, signedIn: false, plan: null as string | null };
let login: () => Promise<void>;

function show(account: typeof existing | null = null) {
  const onSaved = vi.fn();
  const view = render(<ClaudeCodeConnect account={account} onSaved={onSaved} onCancel={vi.fn()} />);
  return { onSaved, ...view };
}

describe("ClaudeCodeConnect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    status = { installed: true, signedIn: false, plan: null };
    login = async () => {
      status = { installed: true, signedIn: true, plan: "max" };
    };
    invoke.mockImplementation(async (command: string) => {
      if (command === "claude_code_status") return status;
      if (command === "claude_code_login") return login();
    });
    createAiAccount.mockResolvedValue({ id: "new", kind: "claude_code" });
  });

  it("signs in through Claude Code and then adds the account by itself, with no secret", async () => {
    const { onSaved } = show();
    fireEvent.click(await screen.findByText("Accedi con Claude"));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: "new", kind: "claude_code" }));
    expect(createAiAccount).toHaveBeenCalledWith(expect.objectContaining({ kind: "claude_code", secret: null }));
  });

  it("signs in again for an account that is already there, without adding another", async () => {
    const { onSaved } = show(existing);
    fireEvent.click(await screen.findByText("Accedi con Claude"));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: "p1", kind: "claude_code" }));
    expect(createAiAccount).not.toHaveBeenCalled();
  });

  it("asks for no sign-in when Claude Code is already signed in", async () => {
    status = { installed: true, signedIn: true, plan: "max" };
    show();
    expect(await screen.findByText(/collegato al tuo abbonamento \(piano Max\)/)).toBeInTheDocument();
    expect(screen.queryByText("Accedi con Claude")).toBeNull();
    expect(screen.getByText("Aggiungi")).toBeInTheDocument();
  });

  it("offers Claude Code when it is not installed, and looks again on request", async () => {
    status = { installed: false, signedIn: false, plan: null };
    show();
    fireEvent.click(await screen.findByText("Scarica Claude Code"));
    expect(openUrl).toHaveBeenCalledWith("https://claude.com/claude-code");
    status = { installed: true, signedIn: false, plan: null };
    fireEvent.click(screen.getByText("Controlla di nuovo"));
    expect(await screen.findByText("Accedi con Claude")).toBeInTheDocument();
  });

  it("ends the program when the sign-in is cancelled or the form is left", async () => {
    let end: (reason: string) => void = () => {};
    login = () => new Promise((_, reject) => (end = reject));
    const { onSaved, unmount } = show();
    fireEvent.click(await screen.findByText("Accedi con Claude"));
    fireEvent.click(await screen.findByText("Annulla"));
    expect(invoke).toHaveBeenCalledWith("claude_code_cancel", { id: expect.any(String) });
    end("cancelled");
    const again = await screen.findByText("Accedi con Claude");
    expect(screen.queryByRole("alert")).toBeNull();

    invoke.mockClear();
    fireEvent.click(again);
    await screen.findByText(/Completa l'accesso/);
    unmount();
    expect(invoke).toHaveBeenCalledWith("claude_code_cancel", { id: expect.any(String) });
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("says so when the sign-in fails, or ends without a plan", async () => {
    login = () => Promise.reject("failed");
    show();
    fireEvent.click(await screen.findByText("Accedi con Claude"));
    expect(await screen.findByRole("alert")).toHaveTextContent("L'accesso non è riuscito. Riprova.");
    login = async () => {};
    fireEvent.click(screen.getByText("Accedi con Claude"));
    expect(await screen.findByRole("alert")).toHaveTextContent("L'accesso non è riuscito. Riprova.");
    expect(createAiAccount).not.toHaveBeenCalled();
  });

  it("shows the way back in under an account only when it does not work", () => {
    const onEdit = vi.fn();
    const { rerender } = render(<ClaudeCodeRow account={existing} failed={false} onEdit={onEdit} />);
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<ClaudeCodeRow account={existing} failed onEdit={onEdit} />);
    fireEvent.click(screen.getByText("Accedi con Claude"));
    expect(onEdit).toHaveBeenCalled();
  });
});
