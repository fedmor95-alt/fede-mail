import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DbMessage } from "@/services/db/messages";
import type { MessageTranslation } from "@/services/ai/translation";

/**
 * A thread whose message is shown translated: the title and the body show
 * the translation, while reply, forward, print and export go on reading the
 * message as it was sent.
 */

const { thread, translateMessage, written } = vi.hoisted(() => ({
  thread: { messages: [] as unknown[] },
  translateMessage: vi.fn(),
  written: { files: [] as string[] },
}));

vi.mock("./ActionBar", () => ({
  ActionBar: (props: Record<"onReply" | "onReplyAll" | "onForward" | "onPrint" | "onExport", () => void>) => (
    <div>
      <button onClick={props.onReply}>reply</button>
      <button onClick={props.onReplyAll}>reply all</button>
      <button onClick={props.onForward}>forward</button>
      <button onClick={props.onPrint}>print</button>
      <button onClick={props.onExport}>export</button>
    </div>
  ),
}));
vi.mock("@/services/messageBodies", () => ({ getMessagesWithBodies: vi.fn(async () => thread.messages) }));
vi.mock("@/services/emailActions", () => ({ markThreadRead: vi.fn(async () => ({ success: true })) }));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async () => null),
  setSetting: vi.fn(async () => {}),
}));
vi.mock("@/services/db/imageAllowlist", () => ({ getAllowlistedSenders: vi.fn(async () => new Set<string>()) }));
vi.mock("./ThreadSummary", () => ({ ThreadSummary: () => null }));
vi.mock("./SmartReplySuggestions", () => ({ SmartReplySuggestions: () => null }));
vi.mock("./ContactSidebar", () => ({ ContactSidebar: () => null }));
vi.mock("./ThreadSidePanels", () => ({ ThreadSidePanels: () => null, shownSidePanels: () => [] }));
vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: () => false }));
vi.mock("./InlineReply", () => ({ InlineReply: () => null }));
vi.mock("./RawMessageModal", () => ({ RawMessageModal: () => null }));
vi.mock("@/components/tasks/TaskSidebar", () => ({ TaskSidebar: () => null }));
vi.mock("@/components/tasks/AiTaskExtractDialog", () => ({ AiTaskExtractDialog: () => null }));
vi.mock("@/components/email/EmailRenderer", () => ({
  EmailRenderer: ({ html, text }: { html: string | null; text: string | null }) => (
    <div data-testid="email-renderer" data-html={html ?? ""} data-text={text ?? ""} />
  ),
}));
vi.mock("@/components/email/InlineAttachmentPreview", () => ({ InlineAttachmentPreview: () => null }));
vi.mock("@/components/email/AttachmentList", () => ({
  AttachmentList: () => null,
  getAttachmentsForMessage: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/components/email/AuthBadge", () => ({ AuthBadge: () => null }));
vi.mock("@/components/email/AuthWarningBanner", () => ({ AuthWarningBanner: () => null }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn(async () => "C:/export/thread.eml") }));
vi.mock("@tauri-apps/plugin-fs", () => ({
  writeTextFile: vi.fn(async (_path: string, content: string) => {
    written.files.push(content);
  }),
}));

// English is translated as soon as the message is opened.
const PREFS = { target: "it", always: ["en"], never: [] as string[] };
vi.mock("@/hooks/translationShared", () => ({
  useTranslationUsable: () => true,
  useTranslationPrefs: (enabled: boolean) => (enabled ? PREFS : null),
  refreshTranslationUsable: async () => true,
}));
vi.mock("@/services/ai/translationPrefs", () => ({
  getTranslationPrefs: vi.fn(async () => PREFS),
  setTranslationPref: vi.fn(async () => {}),
}));
vi.mock("@/services/ai/translation", async () => {
  const detect = await vi.importActual<typeof import("@/services/ai/languageDetect")>("@/services/ai/languageDetect");
  return { ...detect, translateMessage };
});

import { ThreadView } from "./ThreadView";
import { getSetting } from "@/services/db/settings";
import { getAllowlistedSenders } from "@/services/db/imageAllowlist";
import { rememberImagesShown } from "@/utils/imageBlocker";
import { resetMessageTranslationRuns } from "@/hooks/useMessageTranslation";
import { useComposerStore } from "@/stores/composerStore";
import { useTranslationStore } from "@/stores/translationStore";
import type { Thread } from "@/stores/threadStore";
import { createMockDbMessage } from "@/test/mocks/entities.mock";

const ENGLISH =
  "Hi Federico, thanks for getting back to me so quickly. I've attached the updated proposal with the changes we discussed on the call. Let me know if you have any questions.";
const ITALIAN = "Ciao Federico, grazie per la risposta veloce.";

const message: DbMessage = createMockDbMessage({
  id: "m1",
  account_id: "a1",
  thread_id: "t1",
  subject: "Updated proposal",
  from_name: "Sarah",
  from_address: "sarah@example.com",
  to_addresses: "federico@example.com",
  is_read: 1,
  body_html: `<p>${ENGLISH}</p>`,
  body_text: ENGLISH,
});

const translation: MessageTranslation = {
  subject: "Proposta aggiornata",
  bodyHtml: `<p>${ITALIAN}</p>`,
  bodyText: ITALIAN,
  servedBy: { accountId: "ai-1", label: "Claude", kind: "claude", model: "claude-haiku-5-5" },
  fromCache: false,
  untranslated: 0,
  stopped: null,
};

const openThread: Thread = {
  id: "t1",
  accountId: "a1",
  subject: "Updated proposal",
  snippet: "",
  lastMessageAt: 0,
  messageCount: 1,
  isRead: true,
  isStarred: false,
  isPinned: false,
  isMuted: false,
  hasAttachments: false,
  labelIds: [],
  fromName: "Sarah",
  fromAddress: "sarah@example.com",
};

async function showTranslatedThread() {
  render(<ThreadView thread={openThread} />);
  expect(await screen.findByText("Tradotto dall'inglese")).toBeInTheDocument();
}

beforeEach(() => {
  vi.clearAllMocks();
  thread.messages = [message];
  written.files = [];
  resetMessageTranslationRuns();
  useTranslationStore.setState({ byMessage: {} });
  useComposerStore.getState().closeComposer();
  translateMessage.mockResolvedValue(translation);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a thread with a translated message", () => {
  it("shows the translation in the body and in the title, both marked as written by AI", async () => {
    await showTranslatedThread();

    expect(screen.getByTestId("email-renderer")).toHaveAttribute("data-html", `<p>${ITALIAN}</p>`);
    const title = screen.getByRole("heading", { level: 1 });
    expect(title).toHaveTextContent("Proposta aggiornata");
    expect(title.querySelector('[title="Generato dall\'AI: può contenere errori"]')).not.toBeNull();
    expect(translateMessage).toHaveBeenCalledTimes(1);

    // «Mostra originale» brings back both.
    fireEvent.click(screen.getByRole("button", { name: "Mostra originale" }));
    expect(screen.getByTestId("email-renderer")).toHaveAttribute("data-html", `<p>${ENGLISH}</p>`);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Updated proposal");
  });

  it("replies to the message as it was sent", async () => {
    await showTranslatedThread();

    fireEvent.click(screen.getByRole("button", { name: "reply" }));

    const composer = useComposerStore.getState();
    expect(composer.isOpen).toBe(true);
    expect(composer.subject).toBe("Re: Updated proposal");
    expect(composer.bodyHtml).toContain(ENGLISH);
    expect(composer.bodyHtml).not.toContain(ITALIAN);

    fireEvent.click(screen.getByRole("button", { name: "reply all" }));
    expect(useComposerStore.getState().bodyHtml).toContain(ENGLISH);
    expect(useComposerStore.getState().bodyHtml).not.toContain(ITALIAN);
  });

  it("forwards the message as it was sent", async () => {
    await showTranslatedThread();

    fireEvent.click(screen.getByRole("button", { name: "forward" }));

    const composer = useComposerStore.getState();
    expect(composer.subject).toBe("Fwd: Updated proposal");
    expect(composer.bodyHtml).toContain("Oggetto: Updated proposal");
    expect(composer.bodyHtml).toContain(ENGLISH);
    expect(composer.bodyHtml).not.toMatch(/Proposta aggiornata|Ciao Federico/);
  });

  it("prints and exports the message as it was sent", async () => {
    await showTranslatedThread();
    // jsdom has no printer: the page prepared for it is read instead.
    vi.spyOn(console, "error").mockImplementation(() => {});

    fireEvent.click(screen.getByRole("button", { name: "print" }));

    const page = document.querySelector("iframe")?.contentDocument;
    expect(page?.querySelector("h1")?.textContent).toBe("Updated proposal");
    expect(page?.body.textContent).toContain(ENGLISH);
    expect(page?.body.textContent).not.toMatch(/Proposta aggiornata|Ciao Federico/);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "export" }));
    });
    await waitFor(() => expect(written.files).toHaveLength(1));
    expect(written.files[0]).toContain("Subject: Updated proposal");
    expect(written.files[0]).toContain(ENGLISH);
    expect(written.files[0]).not.toMatch(/Proposta aggiornata|Ciao Federico/);
  });
});

describe("printing a message with remote images", () => {
  const LOGO = "https://img.example.com/logo.png";
  async function printed(): Promise<Element | null | undefined> {
    thread.messages = [{ ...message, id: "m-img", body_html: `<p>${ENGLISH}</p><img src="${LOGO}">` }];
    vi.spyOn(console, "error").mockImplementation(() => {});
    await showTranslatedThread();
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "print" }));
    return [...document.querySelectorAll("iframe")].pop()?.contentDocument?.querySelector("img");
  }

  it("does not fetch the ones kept back on screen", async () => {
    expect((await printed())?.getAttribute("src")).toBe("");
  });

  it("prints them when remote images are not hidden, or not for this sender", async () => {
    vi.mocked(getSetting).mockImplementation(async (key) => (key === "block_remote_images" ? "false" : null));
    expect((await printed())?.getAttribute("src")).toBe(LOGO);
    cleanup();

    vi.mocked(getSetting).mockImplementation(async () => null);
    vi.mocked(getAllowlistedSenders).mockResolvedValueOnce(new Set(["sarah@example.com"]));
    expect((await printed())?.getAttribute("src")).toBe(LOGO);
  });

  it("prints them when the user has loaded them on screen", async () => {
    rememberImagesShown("m-img");
    expect((await printed())?.getAttribute("src")).toBe(LOGO);
  });
});
