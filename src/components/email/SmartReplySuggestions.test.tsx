import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/services/ai/features", () => ({
  isAiFeatureUsable: vi.fn(),
  onAiFeaturesChanged: () => () => {},
}));
vi.mock("@/services/ai/aiService", () => ({ generateSmartReplies: vi.fn() }));
vi.mock("@/services/db/aiResults", () => ({
  deleteAiResult: vi.fn(),
  threadFingerprint: (messages: { id: string }[]) => `m${messages.length}:${messages[messages.length - 1]?.id ?? ""}`,
}));

import { SmartReplySuggestions } from "./SmartReplySuggestions";
import { isAiFeatureUsable } from "@/services/ai/features";
import { generateSmartReplies } from "@/services/ai/aiService";
import { AiError } from "@/services/ai/errors";
import { useComposerStore } from "@/stores/composerStore";
import { createMockDbMessage } from "@/test/mocks";

const messages = [
  createMockDbMessage({ id: "m1", thread_id: "t1", from_address: "anna@example.com", subject: "Riunione" }),
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isAiFeatureUsable).mockResolvedValue(true);
  vi.mocked(generateSmartReplies).mockResolvedValue(["Confermo.", "Va bene <b>così</b> & grazie"]);
  useComposerStore.getState().closeComposer();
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

    expect(await screen.findByText("Troppe richieste in poco tempo. Riprova tra un minuto.")).toBeInTheDocument();

    fireEvent.click(screen.getByTitle("Riprova"));

    expect(await screen.findByText("Confermo.")).toBeInTheDocument();
  });
});
