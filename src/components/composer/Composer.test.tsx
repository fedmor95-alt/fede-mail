import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { aiOptions } = vi.hoisted(() => ({ aiOptions: { current: null as AiWritingOptions | null } }));

// What is tested here is what the composer tells the AI about the message
// being written; the AI row and its engine have their own tests.
vi.mock("./ai/useAiWriting", () => ({
  useAiWriting: (_editor: unknown, options: AiWritingOptions) => {
    aiOptions.current = options;
    const nothing = () => {};
    return {
      available: true,
      state: { phase: "idle", request: null, waiting: false, restarted: false, error: null, note: null },
      busy: false,
      hasOwnText: false,
      mode: options.mode,
      rowOpen: false,
      openRow: nothing,
      closeRow: nothing,
      toggleRow: nothing,
      run: nothing,
      keep: nothing,
      discard: nothing,
      retry: nothing,
      stop: nothing,
      settle: nothing,
      translateOffer: null,
      acceptTranslateOffer: nothing,
      dismissTranslateOffer: nothing,
      bar: null,
    };
  },
}));
vi.mock("./ai/AiWritingRow", () => ({ AiWritingRow: () => null }));
vi.mock("./ai/AiWritingOverlay", () => ({ AiWritingOverlay: () => null }));
vi.mock("./EditorToolbar", () => ({ EditorToolbar: () => null }));
vi.mock("./AddressInput", () => ({ AddressInput: () => null }));
vi.mock("./AttachmentPicker", () => ({ AttachmentPicker: () => null }));
vi.mock("./ScheduleSendDialog", () => ({ ScheduleSendDialog: () => null }));
vi.mock("./SignatureSelector", () => ({ SignatureSelector: () => null }));
vi.mock("./TemplatePicker", () => ({ TemplatePicker: () => null }));

vi.mock("@/services/emailActions", () => ({ sendEmail: vi.fn(async () => ({ success: true })), archiveThread: vi.fn(), deleteDraft: vi.fn() }));
vi.mock("@/services/db/contacts", () => ({ upsertContact: vi.fn() }));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn().mockResolvedValue(null), setSetting: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/services/db/scheduledEmails", () => ({ insertScheduledEmail: vi.fn() }));
vi.mock("@/services/db/signatures", () => ({ getDefaultSignature: vi.fn().mockResolvedValue(null) }));
vi.mock("@/services/db/sendAsAliases", () => ({
  getAliasesForAccount: vi.fn().mockResolvedValue([]),
  mapDbAlias: (alias: unknown) => alias,
}));
vi.mock("@/services/db/templates", () => ({ getTemplatesForAccount: vi.fn().mockResolvedValue([]) }));
vi.mock("@/services/composer/draftAutoSave", () => ({ startAutoSave: vi.fn(), stopAutoSave: vi.fn() }));

import { ComposerInConversation } from "@/test/ComposerInConversation";
import type { AiWritingOptions } from "./ai/useAiWriting";
import { getDefaultSignature } from "@/services/db/signatures";
import { useComposerStore } from "@/stores/composerStore";
import { useAccountStore } from "@/stores/accountStore";

const work = { id: "acc-work", email: "me@work.example", displayName: "Lavoro", avatarUrl: null, isActive: true };
const home = { id: "acc-home", email: "me@home.example", displayName: "Casa", avatarUrl: null, isActive: false };

/** What the composer has last told the AI about the message being written. */
function told(): AiWritingOptions {
  if (!aiOptions.current) throw new Error("the composer has not rendered");
  return aiOptions.current;
}

/** Picks another account in "Da", once the addresses of every account are listed. */
async function sendFrom(accountId: string) {
  const from = await screen.findByRole("combobox");
  await waitFor(() => expect(from.querySelectorAll("option")).toHaveLength(2));
  fireEvent.change(from, { target: { value: `account-${accountId}` } });
}

beforeEach(() => {
  vi.clearAllMocks();
  useComposerStore.getState().closeComposer();
  useAccountStore.setState({ accounts: [work, home], activeAccountId: "acc-work" });
});

describe("Composer: which conversation the AI is given, and from which account", () => {
  it("is the thread being answered, in the account the thread is in", async () => {
    useComposerStore.getState().openComposer({ mode: "reply", threadId: "t1", inReplyToMessageId: "m1" });

    render(<ComposerInConversation />);

    expect(told().mode).toBe("reply");
    expect(told().thread).toEqual({ accountId: "acc-work", threadId: "t1" });
  });

  // "Genera risposta" used to look for the thread in the account picked in
  // "Da", where it does not exist: the reply was written without the conversation.
  it("stays the thread's account when the reply is sent from another account", async () => {
    useComposerStore.getState().openComposer({ mode: "reply", threadId: "t1", inReplyToMessageId: "m1" });
    render(<ComposerInConversation />);

    await sendFrom("acc-home");

    await waitFor(() => expect(useComposerStore.getState().fromEmail).toBe("me@home.example"));
    expect(told().thread).toEqual({ accountId: "acc-work", threadId: "t1" });
    // The writing style, instead, is the one of the account the reply leaves from.
    expect(told().accountId).toBe("acc-home");
    expect(told().writer).toEqual({ name: "Casa", email: "me@home.example" });
  });

  it("is in the account the caller names, whatever account is active", async () => {
    useComposerStore.getState().openComposer({
      mode: "reply",
      threadId: "t9",
      threadAccountId: "acc-home",
      inReplyToMessageId: "m9",
    });

    render(<ComposerInConversation />);

    expect(told().thread).toEqual({ accountId: "acc-home", threadId: "t9" });
    expect(told().accountId).toBe("acc-work");
  });

  it("is none for a new message, which is written from its subject and recipients", async () => {
    useComposerStore.getState().openComposer({
      to: ["cliente@example.com"],
      cc: ["socio@example.com"],
      subject: "Preventivo",
    });
    render(<ComposerInConversation />);

    expect(told().mode).toBe("new");
    expect(told().thread).toBeNull();
    expect(told().subject).toBe("Preventivo");
    expect(told().to).toEqual(["cliente@example.com"]);
    expect(told().cc).toEqual(["socio@example.com"]);
    expect(told().accountId).toBe("acc-work");
    expect(told().writer).toEqual({ name: "Lavoro", email: "me@work.example" });
    expect(told().hasSignature).toBe(false);

    await sendFrom("acc-home");

    await waitFor(() => expect(told().accountId).toBe("acc-home"));
  });

  it("knows every address of the user's, so that their own mail is not taken for mail received", async () => {
    useComposerStore.getState().openComposer({ mode: "reply", threadId: "t1" });
    render(<ComposerInConversation />);

    await waitFor(() => expect(told().ownAddresses).toHaveLength(4));
    expect(new Set(told().ownAddresses)).toEqual(new Set(["me@work.example", "me@home.example"]));
  });
});

describe("Composer: a message opened over the one on screen", () => {
  it("gets its signature and its sender again, from its own account", async () => {
    vi.mocked(getDefaultSignature).mockImplementation(async (accountId) =>
      ({ id: `sig-${accountId}`, body_html: `<p>${accountId}</p>` }) as never,
    );
    useComposerStore.getState().openComposer({ subject: "Primo" });
    render(<ComposerInConversation />);
    await waitFor(() => expect(useComposerStore.getState().signatureHtml).toBe("<p>acc-work</p>"));
    await sendFrom("acc-home");
    await waitFor(() => expect(useComposerStore.getState().signatureHtml).toBe("<p>acc-home</p>"));

    act(() => useComposerStore.getState().openComposer({ subject: "Secondo" }));

    await waitFor(() => expect(useComposerStore.getState().signatureHtml).toBe("<p>acc-work</p>"));
    expect(told().accountId).toBe("acc-work");

    // Also when the account does not change.
    act(() => useComposerStore.getState().openComposer({ subject: "Terzo" }));
    expect(useComposerStore.getState().signatureHtml).toBe("");
    await waitFor(() => expect(useComposerStore.getState().signatureHtml).toBe("<p>acc-work</p>"));
  });
});
