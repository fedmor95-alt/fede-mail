import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/services/ai/features", () => ({
  isAiFeatureUsable: vi.fn(),
  onAiFeaturesChanged: () => () => {},
}));
vi.mock("@/services/ai/aiService", () => ({ generateSmartReplies: vi.fn(), getSavedSmartReplies: vi.fn() }));
vi.mock("@/services/db/sendAsAliases", () => ({ getAliasesForAccount: vi.fn() }));
// The wait before asking unasked has its own tests below.
const { dwell } = vi.hoisted(() => ({ dwell: { ms: 0 } }));
vi.mock("@/services/ai/dwell", () => ({
  get AUTOMATIC_DWELL_MS() {
    return dwell.ms;
  },
}));
vi.mock("@/services/db/aiResults", () => ({
  deleteAiResult: vi.fn(),
  threadFingerprint: (messages: { id: string }[]) => `m${messages.length}:${messages[messages.length - 1]?.id ?? ""}`,
}));

vi.mock("@/router/navigate", () => ({ navigateToSettings: vi.fn() }));

import { SmartReplySuggestions } from "./SmartReplySuggestions";
import { navigateToSettings } from "@/router/navigate";
import { isAiFeatureUsable } from "@/services/ai/features";
import { generateSmartReplies, getSavedSmartReplies } from "@/services/ai/aiService";
import { AiError } from "@/services/ai/errors";
import { deleteAiResult } from "@/services/db/aiResults";
import { getAliasesForAccount, type DbSendAsAlias } from "@/services/db/sendAsAliases";
import { useAccountStore } from "@/stores/accountStore";
import { useComposerStore } from "@/stores/composerStore";
import { createMockDbMessage } from "@/test/mocks";

const messages = [
  createMockDbMessage({ id: "m1", thread_id: "t1", from_address: "anna@example.com", subject: "Riunione" }),
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isAiFeatureUsable).mockResolvedValue(true);
  vi.mocked(generateSmartReplies).mockResolvedValue(["Confermo.", "Va bene <b>così</b> & grazie"]);
  vi.mocked(getSavedSmartReplies).mockResolvedValue(null);
  vi.mocked(getAliasesForAccount).mockResolvedValue([]);
  dwell.ms = 0;
  useAccountStore.setState({
    accounts: [{ id: "acc1", email: "io@example.com", displayName: "Io", avatarUrl: null, isActive: true }],
  });
  useComposerStore.getState().closeComposer();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SmartReplySuggestions", () => {
  it("shows the suggestions with the AI mark", async () => {
    render(<SmartReplySuggestions threadId="t1" accountId="acc1" messages={messages} />);

    expect(await screen.findByText("Confermo.")).toBeInTheDocument();
    expect(screen.getByTitle("Generato dall'AI: può contenere errori")).toBeInTheDocument();
  });

  it("puts the chosen suggestion in an editable reply, as text, and sends nothing", async () => {
    render(<SmartReplySuggestions threadId="t1" accountId="acc1" messages={messages} />);

    fireEvent.click(await screen.findByText("Va bene <b>così</b> & grazie"));

    const composer = useComposerStore.getState();
    expect(composer.isOpen).toBe(true);
    expect(composer.mode).toBe("reply");
    expect(composer.to).toEqual(["anna@example.com"]);
    expect(composer.subject).toBe("Re: Riunione");
    expect(composer.bodyHtml).toBe("<p>Va bene &lt;b&gt;così&lt;/b&gt; &amp; grazie</p>");
  });

  it("asks nothing for a no-reply sender, or when the feature is off or has no account", async () => {
    const noReply = render(<SmartReplySuggestions threadId="t1" accountId="acc1" messages={messages} noReply />);
    await act(async () => {});
    expect(noReply.container).toBeEmptyDOMElement();
    noReply.unmount();

    vi.mocked(isAiFeatureUsable).mockResolvedValue(false);
    const unavailable = render(<SmartReplySuggestions threadId="t1" accountId="acc1" messages={messages} />);
    await act(async () => {});
    expect(unavailable.container).toBeEmptyDOMElement();
    expect(isAiFeatureUsable).toHaveBeenCalledWith("smart_replies");
    expect(generateSmartReplies).not.toHaveBeenCalled();
  });

  it("explains a failure in Italian and retries on request", async () => {
    vi.mocked(generateSmartReplies).mockRejectedValueOnce(new AiError("RATE_LIMITED"));
    render(<SmartReplySuggestions threadId="t1" accountId="acc1" messages={messages} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Troppe richieste in poco tempo. Riprova tra un minuto.",
    );
    // Waiting puts it right, not the settings.
    expect(screen.queryByRole("button", { name: "Apri le impostazioni AI" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Riprova" }));

    expect(await screen.findByText("Confermo.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers the settings when the failure is put right there", async () => {
    vi.mocked(generateSmartReplies).mockRejectedValueOnce(new AiError("AUTH_ERROR"));
    render(<SmartReplySuggestions threadId="t1" accountId="acc1" messages={messages} />);

    fireEvent.click(await screen.findByRole("button", { name: "Apri le impostazioni AI" }));

    expect(navigateToSettings).toHaveBeenCalledWith("ai");
  });

  it("leaves only the button when a model had nothing to suggest, and says so to who presses it", async () => {
    vi.mocked(generateSmartReplies).mockResolvedValue([]);
    render(<SmartReplySuggestions threadId="t1" accountId="acc1" messages={messages} />);

    const ask = await screen.findByRole("button", { name: /Proponi risposte/ });
    expect(screen.queryByText("Nessuna risposta da proporre.")).toBeNull();

    fireEvent.click(ask);
    expect(await screen.findByText("Nessuna risposta da proporre.")).toBeInTheDocument();
    // The saved empty answer is dropped, or the press would only read it again.
    expect(deleteAiResult).toHaveBeenCalled();
  });

  it("shows the saved suggestions at once, without asking a model", async () => {
    dwell.ms = 60_000;
    vi.mocked(getSavedSmartReplies).mockResolvedValue(["Salvata."]);
    render(<SmartReplySuggestions threadId="t1" accountId="acc1" messages={messages} />);

    expect(await screen.findByText("Salvata.")).toBeInTheDocument();
    expect(generateSmartReplies).not.toHaveBeenCalled();
  });

  it("asks nothing for conversations the user only passes through", async () => {
    dwell.ms = 700;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { rerender } = render(<SmartReplySuggestions threadId="t1" accountId="acc1" messages={messages} />);
    for (const id of ["t2", "t3", "t4"]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      rerender(<SmartReplySuggestions threadId={id} accountId="acc1" messages={messages} />);
    }
    await act(async () => {});
    expect(generateSmartReplies).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(generateSmartReplies).toHaveBeenCalledTimes(1);
    expect(vi.mocked(generateSmartReplies).mock.calls[0]?.[0]).toBe("t4");
    expect(vi.mocked(generateSmartReplies).mock.calls[0]?.[3]).toMatchObject({ automatic: true });
  });

  it("proposes no answer to what the user wrote last, from any of their addresses", async () => {
    vi.mocked(getAliasesForAccount).mockResolvedValue([{ email: "Vendite@example.com" } as DbSendAsAlias]);
    for (const from of ["IO@example.com", "vendite@example.com"]) {
      const sent = [...messages, createMockDbMessage({ id: "m2", thread_id: "t1", from_address: from })];
      const { container, unmount } = render(<SmartReplySuggestions threadId="t1" accountId="acc1" messages={sent} />);
      // What is learnt in one round is acted on in the next.
      for (let round = 0; round < 4; round++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
      }
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
    expect(generateSmartReplies).not.toHaveBeenCalled();
  });

  it("offers a quiet button, not an error, at the daily limit", async () => {
    vi.mocked(generateSmartReplies).mockRejectedValueOnce(new AiError("DAILY_LIMIT"));
    render(<SmartReplySuggestions threadId="t1" accountId="acc1" messages={messages} />);

    fireEvent.click(await screen.findByRole("button", { name: /Proponi risposte/ }));

    expect(await screen.findByText("Confermo.")).toBeInTheDocument();
    // This time the user asked: the limit does not apply.
    expect(vi.mocked(generateSmartReplies).mock.calls[1]?.[3]?.automatic).toBeFalsy();
  });
});
