import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

// The editor itself is not what is tested here.
vi.mock("@tiptap/react", () => ({
  useEditor: () => ({ getHTML: () => "" }),
  EditorContent: () => null,
}));
vi.mock("./EditorToolbar", () => ({
  EditorToolbar: ({ onToggleAiAssist }: { onToggleAiAssist?: () => void }) => (
    <button onClick={onToggleAiAssist}>Assistente AI</button>
  ),
}));
vi.mock("./AiAssistPanel", () => ({
  AiAssistPanel: ({ accountId, threadId }: { accountId?: string | null; threadId?: string | null }) => (
    <div data-testid="ai-panel" data-account={accountId ?? ""} data-thread={threadId ?? ""} />
  ),
}));
vi.mock("./AddressInput", () => ({ AddressInput: () => null }));
vi.mock("./AttachmentPicker", () => ({ AttachmentPicker: () => null }));
vi.mock("./ScheduleSendDialog", () => ({ ScheduleSendDialog: () => null }));
vi.mock("./SignatureSelector", () => ({ SignatureSelector: () => null }));
vi.mock("./TemplatePicker", () => ({ TemplatePicker: () => null }));

vi.mock("@/services/emailActions", () => ({ sendEmail: vi.fn(), archiveThread: vi.fn(), deleteDraft: vi.fn() }));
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

import { Composer } from "./Composer";
import { useComposerStore } from "@/stores/composerStore";
import { useAccountStore } from "@/stores/accountStore";

const work = { id: "acc-work", email: "me@work.example", displayName: "Lavoro", avatarUrl: null, isActive: true };
const home = { id: "acc-home", email: "me@home.example", displayName: "Casa", avatarUrl: null, isActive: false };

function panel() {
  return screen.getByTestId("ai-panel");
}

async function openAiPanel() {
  render(<Composer />);
  fireEvent.click(await screen.findByRole("button", { name: "Assistente AI" }));
  return panel();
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

describe("Composer: which account the AI panel reads the thread from", () => {
  it("is the account the thread is in", async () => {
    useComposerStore.getState().openComposer({ mode: "reply", threadId: "t1", inReplyToMessageId: "m1" });

    const shown = await openAiPanel();

    expect(shown.dataset.thread).toBe("t1");
    expect(shown.dataset.account).toBe("acc-work");
  });

  // "Genera risposta" used to look for the thread in the account picked in
  // "Da", where it does not exist: the reply was written without the conversation.
  it("stays the thread's account when the reply is sent from another account", async () => {
    useComposerStore.getState().openComposer({ mode: "reply", threadId: "t1", inReplyToMessageId: "m1" });
    await openAiPanel();

    await sendFrom("acc-home");

    await waitFor(() => expect(useComposerStore.getState().fromEmail).toBe("me@home.example"));
    expect(panel().dataset.account).toBe("acc-work");
    expect(panel().dataset.thread).toBe("t1");
  });

  it("is the account the caller names, whatever account is active", async () => {
    useComposerStore.getState().openComposer({
      mode: "reply",
      threadId: "t9",
      threadAccountId: "acc-home",
      inReplyToMessageId: "m9",
    });

    expect((await openAiPanel()).dataset.account).toBe("acc-home");
  });

  it("is the sending account for a new message, which has no thread", async () => {
    useComposerStore.getState().openComposer();
    const shown = await openAiPanel();
    expect(shown.dataset.thread).toBe("");
    expect(shown.dataset.account).toBe("acc-work");

    await sendFrom("acc-home");

    await waitFor(() => expect(panel().dataset.account).toBe("acc-home"));
  });
});
