import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const { signInWithChatGpt, signOutChatGpt, markChatGptWelcomed, openUrl, checkAiAccount, addAccountToLines } = vi.hoisted(
  () => ({
    signInWithChatGpt: vi.fn(),
    signOutChatGpt: vi.fn(),
    markChatGptWelcomed: vi.fn(),
    openUrl: vi.fn(),
    checkAiAccount: vi.fn(),
    addAccountToLines: vi.fn(),
  }),
);

vi.mock("@/services/ai/chatgpt/auth", async () => {
  const actual = await vi.importActual<typeof import("@/services/ai/chatgpt/auth")>("@/services/ai/chatgpt/auth");
  return { ...actual, signInWithChatGpt, signOutChatGpt, markChatGptWelcomed };
});
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("./accountCheck", () => ({ checkAiAccount }));
vi.mock("./lineDefaults", () => ({ addAccountToLines }));
vi.mock("@/services/db/aiAccounts", () => ({
  createAiAccount: vi.fn(),
  updateAiAccount: vi.fn(),
  deleteAiAccount: vi.fn(),
  getAiAccountInfo: vi.fn(),
}));
vi.mock("@/services/ai/line", () => ({ removeAccountFromLines: vi.fn() }));

import { ChatGptSignInError, type SignInOptions } from "@/services/ai/chatgpt/auth";
import {
  CHATGPT_PLAN_PAUSE_MS,
  getChatGptPlanPause,
  pauseChatGptPlan,
  resetChatGptPlanPauses,
} from "@/services/ai/chatgpt/pause";
import { removeAccountFromLines } from "@/services/ai/line";
import { deleteAiAccount, getAiAccountInfo } from "@/services/db/aiAccounts";
import { createMockAiAccountInfo as aiAccount } from "@/test/mocks";
import { AiAccountsSection } from "./AiAccountsSection";
import { ChatGptAccountRow, ChatGptConnect } from "./ChatGptConnect";

const registration = {
  clientId: "oaiapp_abc",
  subject: "user-1",
  issuer: "https://auth.openai.com",
  email: "fede@example.com",
  name: "Fede",
};
const connected = aiAccount({
  id: "c1",
  kind: "chatgpt",
  label: "ChatGPT (fede@example.com)",
  hasSecret: true,
  meta: { chatgpt: { ...registration, welcomed: true } },
  revision: "rc",
});
const justConnected = { ...connected, meta: { chatgpt: registration } };
const disconnected = { ...connected, hasSecret: false, revision: "rd" };
/** A session that ended by itself: the secret holds no token, only who the account is for the next sign-in. */
const ended = { ...connected, meta: { chatgpt: { ...registration, welcomed: true, signedOut: true } }, revision: "re" };

/** A sign-in that stays in the browser until the test ends it. */
function pendingSignIn() {
  let finish!: (result: { accountId: string; kind: "chatgpt"; created: boolean; email: string | null }) => void;
  let fail!: (error: unknown) => void;
  let options: SignInOptions | undefined;
  signInWithChatGpt.mockImplementation(
    (given: SignInOptions) =>
      new Promise((resolve, reject) => {
        options = given;
        finish = resolve;
        fail = reject;
        given.signal?.addEventListener("abort", () => reject(new ChatGptSignInError("cancelled", "Accesso annullato.")));
      }),
  );
  return {
    finish: (accountId = "c1") => finish({ accountId, kind: "chatgpt", created: true, email: "fede@example.com" }),
    fail: (error: unknown) => fail(error),
    options: () => options!,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetChatGptPlanPauses();
  signOutChatGpt.mockResolvedValue({ revoked: true });
  markChatGptWelcomed.mockResolvedValue(undefined);
  openUrl.mockResolvedValue(undefined);
  checkAiAccount.mockResolvedValue({ ok: true });
  addAccountToLines.mockResolvedValue(true);
});

describe("ChatGptConnect", () => {
  it("says what happens before the first sign-in, and asks for nothing to type", () => {
    render(<ChatGptConnect account={null} onSaved={vi.fn()} onCancel={vi.fn()} />);

    expect(screen.getByText("A OpenAI arriva il testo delle email su cui chiedi all'AI di lavorare.")).toBeInTheDocument();
    expect(screen.getByText("L'uso conta sul tuo piano ChatGPT.")).toBeInTheDocument();
    expect(screen.getByText("L'accesso resta salvato solo su questo computer, cifrato.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continua con ChatGPT" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(signInWithChatGpt).not.toHaveBeenCalled();
  });

  it("signs in through the browser and hands the new account over", async () => {
    const signIn = pendingSignIn();
    const onSaved = vi.fn();
    render(<ChatGptConnect account={null} onSaved={onSaved} onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Continua con ChatGPT" }));

    expect(await screen.findByText("Apro il browser...")).toBeInTheDocument();
    expect(signIn.options().accountId).toBeUndefined();
    signIn.options().onBrowserOpened?.();
    expect(await screen.findByText("Completa l'accesso nel browser che si è aperto.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continua con ChatGPT" })).toBeNull();

    signIn.finish("c9");

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: "c9", kind: "chatgpt" }));
  });

  it("gives the attempt up when the user cancels while the browser is open", async () => {
    const signIn = pendingSignIn();
    const onSaved = vi.fn();
    render(<ChatGptConnect account={null} onSaved={onSaved} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Continua con ChatGPT" }));
    await screen.findByText("Apro il browser...");

    fireEvent.click(screen.getByRole("button", { name: "Annulla" }));

    // Back to the start, with no error for something the user chose.
    expect(await screen.findByRole("button", { name: "Continua con ChatGPT" })).toBeInTheDocument();
    expect(signIn.options().signal?.aborted).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("gives the attempt up when the form is closed", async () => {
    const signIn = pendingSignIn();
    const { unmount } = render(<ChatGptConnect account={null} onSaved={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Continua con ChatGPT" }));
    await screen.findByText("Apro il browser...");

    unmount();

    expect(signIn.options().signal?.aborted).toBe(true);
  });

  it("shows why a sign-in failed, in Italian, and lets the user try again", async () => {
    signInWithChatGpt.mockRejectedValueOnce(
      new ChatGptSignInError("denied", "Hai scelto di non dare l'accesso: nessun account è stato collegato."),
    );
    const onSaved = vi.fn();
    render(<ChatGptConnect account={null} onSaved={onSaved} onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Continua con ChatGPT" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Hai scelto di non dare l'accesso: nessun account è stato collegato.",
    );
    expect(screen.getByRole("button", { name: "Continua con ChatGPT" })).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("never shows the raw text of an unexpected error", async () => {
    signInWithChatGpt.mockRejectedValueOnce(new TypeError("Cannot read properties of undefined (reading 'x')"));
    render(<ChatGptConnect account={null} onSaved={vi.fn()} onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Continua con ChatGPT" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Non sono riuscito a completare l'accesso. Riprova.");
  });

  it("signs in again for a disconnected account, on that account", async () => {
    const signIn = pendingSignIn();
    const onSaved = vi.fn();
    render(<ChatGptConnect account={disconnected} onSaved={onSaved} onCancel={vi.fn()} />);

    expect(screen.getByText("Accedi di nuovo con il tuo account ChatGPT.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continua con ChatGPT" }));
    await screen.findByText("Apro il browser...");

    expect(signIn.options().accountId).toBe("c1");
    signIn.finish("c1");
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: "c1", kind: "chatgpt" }));
  });

  it("has nothing to sign in for an account that is connected", () => {
    const onCancel = vi.fn();
    render(<ChatGptConnect account={connected} onSaved={vi.fn()} onCancel={onCancel} />);

    expect(screen.getByText("Collegato come fede@example.com.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continua con ChatGPT" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Chiudi" }));
    expect(onCancel).toHaveBeenCalled();
  });

  it("leaves without signing in when the user cancels at the start", () => {
    const onCancel = vi.fn();
    render(<ChatGptConnect account={null} onSaved={vi.fn()} onCancel={onCancel} />);

    fireEvent.click(screen.getByRole("button", { name: "Annulla" }));

    expect(onCancel).toHaveBeenCalled();
    expect(signInWithChatGpt).not.toHaveBeenCalled();
  });
});

describe("ChatGptAccountRow", () => {
  it("says the account uses the ChatGPT plan and links to the usage page", async () => {
    render(<ChatGptAccountRow account={connected} onEdit={vi.fn()} />);

    expect(screen.getByText("Usa il piano ChatGPT")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Gestisci utilizzo" }));

    await waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://chatgpt.com/settings/usage"));
  });

  it("disconnects the account", async () => {
    render(<ChatGptAccountRow account={connected} onEdit={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Disconnetti" }));

    await waitFor(() => expect(signOutChatGpt).toHaveBeenCalledWith("c1"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Disconnetti" })).not.toBeDisabled());
    expect(screen.queryByText(/ChatGPT non ha confermato/)).toBeNull();
  });

  it("says what to do when ChatGPT did not confirm the disconnection, also once the account shows as signed out", async () => {
    signOutChatGpt.mockResolvedValue({ revoked: false });
    const { rerender } = render(<ChatGptAccountRow account={connected} onEdit={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Disconnetti" }));

    const notice =
      "Disconnesso da questo computer. ChatGPT non ha confermato: per sicurezza togli Velo Fedmor dalle app collegate, nelle impostazioni di ChatGPT.";
    expect(await screen.findByText(notice)).toBeInTheDocument();

    // The list reloads: the tokens are gone.
    rerender(<ChatGptAccountRow account={disconnected} onEdit={vi.fn()} />);
    expect(screen.getByText(notice)).toBeInTheDocument();
    expect(screen.getByText("Accesso non attivo.")).toBeInTheDocument();
    expect(screen.queryByText("Usa il piano ChatGPT")).toBeNull();
  });

  it("confirms once, after the first sign-in, that the plan is being used and where its usage is managed", async () => {
    const { rerender } = render(<ChatGptAccountRow account={justConnected} onEdit={vi.fn()} />);

    // A window over the page, to be read before going on.
    expect(screen.getByText("Stai usando il tuo piano ChatGPT")).toBeInTheDocument();
    expect(
      screen.getByText(/conta sul tuo piano ChatGPT\. L'utilizzo si vede e si gestisce\s+nelle impostazioni di ChatGPT\./),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ho capito" }));

    await waitFor(() => expect(screen.queryByText("Stai usando il tuo piano ChatGPT")).toBeNull());
    expect(markChatGptWelcomed).toHaveBeenCalledWith("c1");

    rerender(<ChatGptAccountRow account={connected} onEdit={vi.fn()} />);
    expect(screen.queryByText("Stai usando il tuo piano ChatGPT")).toBeNull();
    expect(screen.getByText("Usa il piano ChatGPT")).toBeInTheDocument();
  });

  it("takes closing the confirmation any other way as read", async () => {
    render(<ChatGptAccountRow account={justConnected} onEdit={vi.fn()} />);

    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => expect(screen.queryByText("Stai usando il tuo piano ChatGPT")).toBeNull());
    expect(markChatGptWelcomed).toHaveBeenCalledWith("c1");
  });

  it("does not show the confirmation for an account that was told already, or has no sign-in", () => {
    const { rerender } = render(<ChatGptAccountRow account={connected} onEdit={vi.fn()} />);
    expect(screen.queryByText("Stai usando il tuo piano ChatGPT")).toBeNull();

    rerender(<ChatGptAccountRow account={{ ...justConnected, hasSecret: false }} onEdit={vi.fn()} />);
    expect(screen.queryByText("Stai usando il tuo piano ChatGPT")).toBeNull();
  });

  it("treats a session that ended by itself as an account to sign in again", () => {
    const onEdit = vi.fn();
    render(<ChatGptAccountRow account={ended} onEdit={onEdit} />);

    // Something is still saved for it (who it is, for the next sign-in), but it is not a sign-in.
    expect(screen.getByText("Accesso non attivo.")).toBeInTheDocument();
    expect(screen.queryByText("Usa il piano ChatGPT")).toBeNull();
    expect(screen.queryByRole("button", { name: "Disconnetti" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Accedi di nuovo" }));
    expect(onEdit).toHaveBeenCalled();
  });

  describe("when the plan cannot be used for now", () => {
    const limit = {
      reason: "usage_limit" as const,
      code: "QUOTA_EXCEEDED" as const,
      message: "Hai raggiunto il limite di utilizzo del piano ChatGPT.",
    };

    it("says so in a compact message, with the usage page as the first thing to do", async () => {
      render(<ChatGptAccountRow account={connected} onEdit={vi.fn()} />);
      expect(screen.queryByRole("group", { name: "Piano ChatGPT in pausa" })).toBeNull();

      // A request found the limit while the page was open.
      act(() => pauseChatGptPlan("c1", limit));

      const message = within(screen.getByRole("group", { name: "Piano ChatGPT in pausa" }));
      expect(message.getByText("Limite di utilizzo raggiunto")).toBeInTheDocument();
      expect(message.getByText(/Hai raggiunto il limite di utilizzo del piano ChatGPT\. Per qualche minuto le richieste non partono/)).toBeInTheDocument();
      // One way to the usage page, and it is the main action.
      expect(screen.getAllByRole("button", { name: "Gestisci utilizzo" })).toHaveLength(1);
      fireEvent.click(message.getByRole("button", { name: "Gestisci utilizzo" }));
      await waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://chatgpt.com/settings/usage"));
      // Still the plan's account, and still possible to leave.
      expect(screen.getByText("Usa il piano ChatGPT")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Disconnetti" })).toBeInTheDocument();
    });

    it("lets the user try again without waiting", () => {
      pauseChatGptPlan("c1", limit);
      render(<ChatGptAccountRow account={connected} onEdit={vi.fn()} />);

      fireEvent.click(screen.getByRole("button", { name: "Riprova ora" }));

      expect(getChatGptPlanPause("c1")).toBeNull();
      expect(screen.queryByRole("group", { name: "Piano ChatGPT in pausa" })).toBeNull();
      expect(screen.getByRole("button", { name: "Gestisci utilizzo" })).toBeInTheDocument();
    });

    it("gives the reason when it is not about the limit, without sending to the usage page for it", () => {
      pauseChatGptPlan("c1", {
        reason: "not_eligible",
        code: "AUTH_ERROR",
        message: "Il tuo account ChatGPT non può usare il piano da altre app.",
      });
      render(<ChatGptAccountRow account={connected} onEdit={vi.fn()} />);

      const message = within(screen.getByRole("group", { name: "Piano ChatGPT in pausa" }));
      expect(message.getByText("Il piano ChatGPT non si può usare")).toBeInTheDocument();
      expect(message.getByText(/Il tuo account ChatGPT non può usare il piano da altre app\./)).toBeInTheDocument();
      expect(message.queryByRole("button", { name: "Gestisci utilizzo" })).toBeNull();
      expect(message.getByRole("button", { name: "Riprova ora" })).toBeInTheDocument();
    });

    it("goes away by itself when the pause is over", () => {
      vi.useFakeTimers();
      try {
        pauseChatGptPlan("c1", limit);
        render(<ChatGptAccountRow account={connected} onEdit={vi.fn()} />);
        expect(screen.getByRole("group", { name: "Piano ChatGPT in pausa" })).toBeInTheDocument();

        act(() => {
          vi.advanceTimersByTime(CHATGPT_PLAN_PAUSE_MS + 100);
        });

        expect(screen.queryByRole("group", { name: "Piano ChatGPT in pausa" })).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("is about that account only", () => {
      pauseChatGptPlan("another", limit);
      render(<ChatGptAccountRow account={connected} onEdit={vi.fn()} />);

      expect(screen.queryByRole("group", { name: "Piano ChatGPT in pausa" })).toBeNull();
    });
  });

  it("offers to sign in again when the account is disconnected", () => {
    const onEdit = vi.fn();
    render(<ChatGptAccountRow account={disconnected} onEdit={onEdit} />);

    expect(screen.getByText("Accesso non attivo.")).toBeInTheDocument();
    expect(screen.queryByText("Usa il piano ChatGPT")).toBeNull();
    expect(screen.queryByRole("button", { name: "Disconnetti" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Accedi di nuovo" }));
    expect(onEdit).toHaveBeenCalled();
  });
});

describe("a ChatGPT account in the accounts list", () => {
  it("is offered in the picker and joins the lines after the sign-in", async () => {
    signInWithChatGpt.mockResolvedValue({ accountId: "c1", kind: "chatgpt", created: true, email: "fede@example.com" });
    vi.mocked(getAiAccountInfo).mockResolvedValue(justConnected);
    const onChanged = vi.fn();
    render(<AiAccountsSection accounts={[]} onChanged={onChanged} />);

    fireEvent.click(screen.getByRole("button", { name: "Aggiungi account" }));
    fireEvent.click(screen.getByText("Con il tuo piano ChatGPT (Plus o Pro): accedi dal browser, senza chiave API."));
    expect(screen.queryByLabelText("Nome")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continua con ChatGPT" }));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    // Which lines it joins is decided there, from the kind: not the one for automatic jobs.
    expect(addAccountToLines).toHaveBeenCalledWith(justConnected);
  });

  it("shows under the account how it is paid for, and opens the sign-in from there when it is disconnected", async () => {
    const { rerender } = render(<AiAccountsSection accounts={[connected]} onChanged={vi.fn()} />);

    expect(screen.getByText("ChatGPT (fede@example.com)")).toBeInTheDocument();
    expect(screen.getByText("Usa il piano ChatGPT")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Gestisci utilizzo" })).toBeInTheDocument();

    rerender(<AiAccountsSection accounts={[disconnected]} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Accedi di nuovo" }));

    expect(await screen.findByRole("button", { name: "Continua con ChatGPT" })).toBeInTheDocument();
  });

  it("stops saying the account is connected in the open form once it is disconnected from its row", async () => {
    const { rerender } = render(<AiAccountsSection accounts={[connected]} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByLabelText("Modifica ChatGPT (fede@example.com)"));
    expect(screen.getByText("Collegato come fede@example.com.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Disconnetti" }));
    await waitFor(() => expect(signOutChatGpt).toHaveBeenCalledWith("c1"));
    // What the settings page does once the tokens are removed: the list is read again.
    rerender(<AiAccountsSection accounts={[disconnected]} onChanged={vi.fn()} />);

    expect(screen.getByText("Accesso non attivo.")).toBeInTheDocument();
    expect(screen.queryByText("Collegato come fede@example.com.")).toBeNull();
    expect(screen.getByText("Accedi di nuovo con il tuo account ChatGPT.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continua con ChatGPT" })).toBeInTheDocument();
  });

  it("offers the sign-in, in the row and in the form, for a session that ended by itself", () => {
    render(<AiAccountsSection accounts={[ended]} onChanged={vi.fn()} />);

    expect(screen.getByText("Accesso non attivo.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Accedi di nuovo" }));

    expect(screen.queryByText("Collegato come fede@example.com.")).toBeNull();
    expect(screen.getByRole("button", { name: "Continua con ChatGPT" })).toBeInTheDocument();
  });

  it("ends the session at ChatGPT before deleting the account", async () => {
    const onChanged = vi.fn();
    render(<AiAccountsSection accounts={[connected]} onChanged={onChanged} />);

    fireEvent.click(screen.getByLabelText("Elimina ChatGPT (fede@example.com)"));
    const dialog = (await screen.findByText("Eliminare l'account?")).closest("div")!.parentElement!;
    expect(within(dialog).getByText(/viene disconnesso da ChatGPT ed eliminato/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/chiave/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Elimina" }));

    await waitFor(() => expect(deleteAiAccount).toHaveBeenCalledWith("c1"));
    expect(signOutChatGpt).toHaveBeenCalledWith("c1");
    expect(removeAccountFromLines).toHaveBeenCalledWith("c1");
    expect(signOutChatGpt.mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(deleteAiAccount).mock.invocationCallOrder[0]!,
    );
    expect(screen.queryByText(/ChatGPT non ha confermato/)).toBeNull();
  });

  it("deletes the account anyway when ChatGPT does not confirm, and says what is left to do", async () => {
    signOutChatGpt.mockRejectedValue(new Error("offline"));
    render(<AiAccountsSection accounts={[connected]} onChanged={vi.fn()} />);

    fireEvent.click(screen.getByLabelText("Elimina ChatGPT (fede@example.com)"));
    const dialog = (await screen.findByText("Eliminare l'account?")).closest("div")!.parentElement!;
    fireEvent.click(within(dialog).getByRole("button", { name: "Elimina" }));

    await waitFor(() => expect(deleteAiAccount).toHaveBeenCalledWith("c1"));
    expect(
      await screen.findByText(
        "Account eliminato. ChatGPT non ha confermato: per sicurezza togli Velo Fedmor dalle app collegate, nelle impostazioni di ChatGPT.",
      ),
    ).toBeInTheDocument();
  });

  it("has no session to end for an account that is already disconnected", async () => {
    render(<AiAccountsSection accounts={[disconnected]} onChanged={vi.fn()} />);

    fireEvent.click(screen.getByLabelText("Elimina ChatGPT (fede@example.com)"));
    const dialog = (await screen.findByText("Eliminare l'account?")).closest("div")!.parentElement!;
    fireEvent.click(within(dialog).getByRole("button", { name: "Elimina" }));

    await waitFor(() => expect(deleteAiAccount).toHaveBeenCalledWith("c1"));
    expect(signOutChatGpt).not.toHaveBeenCalled();
  });
});
