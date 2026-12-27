import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("./EditorToolbar", () => ({ EditorToolbar: () => null }));
vi.mock("./AttachmentPicker", () => ({ AttachmentPicker: () => null }));
vi.mock("./ScheduleSendDialog", () => ({ ScheduleSendDialog: () => null }));
vi.mock("./SignatureSelector", () => ({ SignatureSelector: () => null }));
vi.mock("./TemplatePicker", () => ({ TemplatePicker: () => null }));
vi.mock("./ai/AiWritingRow", () => ({ AiWritingRow: () => null }));
vi.mock("./ai/AiWritingOverlay", () => ({ AiWritingOverlay: () => null }));
vi.mock("@/services/emailActions", () => ({ sendEmail: vi.fn(), archiveThread: vi.fn(), deleteDraft: vi.fn() }));
vi.mock("@/services/db/contacts", () => ({ upsertContact: vi.fn(), searchAddressSuggestions: vi.fn(async () => []) }));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(async () => null), setSetting: vi.fn(async () => {}) }));
vi.mock("@/services/db/scheduledEmails", () => ({ insertScheduledEmail: vi.fn() }));
vi.mock("@/services/db/signatures", () => ({ getDefaultSignature: vi.fn(async () => null) }));
vi.mock("@/services/db/sendAsAliases", () => ({ getAliasesForAccount: vi.fn(async () => []), mapDbAlias: (a: unknown) => a }));
vi.mock("@/services/db/templates", () => ({ getTemplatesForAccount: vi.fn(async () => []) }));
vi.mock("@/services/composer/draftAutoSave", () => ({ startAutoSave: vi.fn(), stopAutoSave: vi.fn() }));
vi.mock("@/services/composer/composerWindow", () => ({ openComposerWindow: vi.fn(async () => {}) }));
vi.mock("@/router/navigate", () => ({ navigateToThread: vi.fn(), getActiveLabel: () => "inbox" }));

import { navigateToThread } from "@/router/navigate";
import { openComposerWindow } from "@/services/composer/composerWindow";
import { openReply } from "@/services/composer/openReply";
import { useAccountStore } from "@/stores/accountStore";
import { isReplyParked } from "@/stores/composerDockStore";
import { useComposerStore } from "@/stores/composerStore";
import { useThreadStore, type Thread } from "@/stores/threadStore";
import { Composer } from "./Composer";
import { ComposerSlot } from "./ComposerSlot";

const reply = {
  mode: "reply" as const,
  to: ["anna@example.com"],
  subject: "Re: Riunione",
  bodyHtml: "<p>Ci sono</p>",
  threadId: "t1",
  threadAccountId: "a1",
  inReplyToMessageId: "m1",
};

function App({ thread }: { thread: string | null }) {
  return (
    <>
      <main>{thread && <ComposerSlot key={thread} accountId="a1" threadId={thread} />}</main>
      <Composer />
    </>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useComposerStore.getState().closeComposer();
  useAccountStore.setState({
    accounts: [{ id: "a1", email: "me@example.com", displayName: "Io", avatarUrl: null, isActive: true }],
    activeAccountId: "a1",
  });
  useThreadStore.setState({ threadMap: new Map([["t1", { id: "t1", accountId: "a1" } as Thread]]) });
});

describe("a reply, written inside its conversation", () => {
  it("is among the messages, with nothing laid over the app", () => {
    useComposerStore.getState().openComposer(reply);
    const { container } = render(<App thread="t1" />);

    expect(screen.getByTestId("composer-slot")).toContainElement(screen.getByRole("group", { name: "Rispondi" }));
    expect(screen.getByText("Ci sono")).toBeInTheDocument();
    expect(container.querySelector(".backdrop-animate")).toBeNull();
  });

  it("waits, with what was written, while another conversation is open, and comes back with its own", async () => {
    useComposerStore.getState().openComposer(reply);
    const view = render(<App thread="t1" />);
    view.rerender(<App thread="t2" />);

    expect(isReplyParked()).toBe(true);
    expect(screen.queryByText("Ci sono")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Riprendi" }, { timeout: 2000 }));
    expect(navigateToThread).toHaveBeenCalledWith("t1");

    view.rerender(<App thread="t1" />);
    expect(isReplyParked()).toBe(false);
    expect(await screen.findByText("Ci sono")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Riprendi" })).toBeNull();
  });

  it("opens over the app when its conversation is not in the list on screen", async () => {
    useThreadStore.setState({ threadMap: new Map() });
    useComposerStore.getState().openComposer(reply);
    render(<App thread={null} />);

    fireEvent.click(await screen.findByRole("button", { name: "Riprendi" }, { timeout: 2000 }));

    expect(navigateToThread).not.toHaveBeenCalled();
    expect(await screen.findByText("Ci sono")).toBeInTheDocument();
  });

  it("goes to a window of its own with what was written", async () => {
    useComposerStore.getState().openComposer(reply);
    render(<App thread="t1" />);

    fireEvent.click(screen.getByTitle("Apri in una nuova finestra"));

    await waitFor(() => expect(useComposerStore.getState().isOpen).toBe(false));
    expect(vi.mocked(openComposerWindow).mock.calls[0]?.[0]).toMatchObject({
      mode: "reply",
      threadId: "t1",
      bodyHtml: "<p>Ci sono</p>",
    });
  });

  it("stays as written when «Rispondi» is pressed again, and changes only its recipients for «Rispondi a tutti»", () => {
    act(() => openReply(reply));
    useComposerStore.getState().setBodyHtml("<p>Scritto da me</p>");

    act(() => openReply(reply));
    expect(useComposerStore.getState().bodyHtml).toBe("<p>Scritto da me</p>");

    act(() => openReply({ ...reply, mode: "replyAll", cc: ["bruno@example.com"] }));
    expect(useComposerStore.getState()).toMatchObject({
      mode: "replyAll",
      cc: ["bruno@example.com"],
      showCcBcc: true,
      bodyHtml: "<p>Scritto da me</p>",
    });

    act(() => openReply({ ...reply, inReplyToMessageId: "m2" }));
    expect(useComposerStore.getState().bodyHtml).toBe("<p>Ci sono</p>");
  });

  it("can be sent again after the sending was stopped with «Annulla»", async () => {
    render(<App thread="t1" />);
    for (let i = 0; i < 2; i++) {
      act(() => useComposerStore.getState().openComposer(reply));
      fireEvent.click(screen.getByRole("button", { name: "Invia" }));
      await waitFor(() => expect(useComposerStore.getState().isOpen).toBe(false));
      // What "Annulla" does.
      const { undoSendTimer, setUndoSendVisible } = useComposerStore.getState();
      if (undoSendTimer) clearTimeout(undoSendTimer);
      act(() => setUndoSendVisible(false));
    }
  });

  it("leaves room for a new message, which gets its own window", async () => {
    useComposerStore.getState().openComposer(reply);
    useComposerStore.getState().openComposer();

    await waitFor(() => expect(openComposerWindow).toHaveBeenCalledTimes(1));
    expect(useComposerStore.getState().threadId).toBe("t1");
  });
});

describe("the composer in a window of its own", () => {
  it("fills it, without a second title bar", () => {
    useComposerStore.getState().openComposer(reply);
    render(<Composer standalone />);

    expect(screen.getByText("Ci sono")).toBeInTheDocument();
    expect(screen.queryByTitle("Apri in una nuova finestra")).toBeNull();
    expect(screen.queryByTitle("Chiudi il messaggio")).toBeNull();
    expect(screen.getByRole("group", { name: "Rispondi" }).className).not.toContain("rounded-lg");
  });
});
