import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/services/ai/features", () => ({
  isAiFeatureUsable: vi.fn(),
  onAiFeaturesChanged: () => () => {},
}));
vi.mock("@/services/ai/aiService", () => ({ summarizeThread: vi.fn() }));
vi.mock("@/services/db/aiResults", () => ({
  deleteAiResult: vi.fn(),
  threadFingerprint: (messages: { id: string }[]) => `m${messages.length}:${messages[messages.length - 1]?.id ?? ""}`,
}));

import { ThreadSummary } from "./ThreadSummary";
import { isAiFeatureUsable } from "@/services/ai/features";
import { summarizeThread } from "@/services/ai/aiService";
import { deleteAiResult } from "@/services/db/aiResults";
import { AiError } from "@/services/ai/errors";
import { createMockDbMessage } from "@/test/mocks";

const two = [createMockDbMessage({ id: "m1" }), createMockDbMessage({ id: "m2" })];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isAiFeatureUsable).mockResolvedValue(true);
  vi.mocked(summarizeThread).mockResolvedValue("Anna propone giovedì, Mario conferma.");
});

describe("ThreadSummary", () => {
  it("shows the summary with the AI mark", async () => {
    render(<ThreadSummary threadId="t1" accountId="acc1" messages={two} />);

    expect(await screen.findByText("Anna propone giovedì, Mario conferma.")).toBeInTheDocument();
    expect(screen.getByTitle("Generato dall'AI: può contenere errori")).toBeInTheDocument();
  });

  it("stays hidden for a single message, or when the feature is off or has no account", async () => {
    const { container, unmount } = render(<ThreadSummary threadId="t1" accountId="acc1" messages={[two[0]!]} />);
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    unmount();

    vi.mocked(isAiFeatureUsable).mockResolvedValue(false);
    const off = render(<ThreadSummary threadId="t1" accountId="acc1" messages={two} />);
    await act(async () => {});
    expect(off.container).toBeEmptyDOMElement();
    expect(isAiFeatureUsable).toHaveBeenCalledWith("thread_summary");
    expect(summarizeThread).not.toHaveBeenCalled();
  });

  it("shows the text as it arrives and starts over when another model takes over", async () => {
    let finish: (text: string) => void = () => {};
    let options: { onDelta?: (t: string) => void; onRestart?: () => void } = {};
    vi.mocked(summarizeThread).mockImplementation((_t, _a, _m, opts) => {
      options = opts ?? {};
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    render(<ThreadSummary threadId="t1" accountId="acc1" messages={two} />);
    await waitFor(() => expect(summarizeThread).toHaveBeenCalled());

    act(() => options.onDelta?.("Prima "));
    act(() => options.onDelta?.("metà"));
    expect(screen.getByText("Prima metà")).toBeInTheDocument();

    act(() => options.onRestart?.());
    expect(screen.queryByText("Prima metà")).toBeNull();
    act(() => options.onDelta?.("Da capo"));
    expect(screen.getByText("Da capo")).toBeInTheDocument();

    await act(async () => finish("Testo finale."));
    expect(screen.getByText("Testo finale.")).toBeInTheDocument();
  });

  it("explains a failure in Italian and offers to retry", async () => {
    vi.mocked(summarizeThread).mockRejectedValueOnce(new AiError("AUTH_ERROR"));
    render(<ThreadSummary threadId="t1" accountId="acc1" messages={two} />);

    expect(await screen.findByText("La chiave non è valida o è scaduta.")).toBeInTheDocument();

    fireEvent.click(screen.getByTitle("Riprova"));

    expect(await screen.findByText("Anna propone giovedì, Mario conferma.")).toBeInTheDocument();
    expect(deleteAiResult).toHaveBeenCalledWith("acc1", "t1", "summary");
  });

  it("never shows a provider's raw error text", async () => {
    vi.mocked(summarizeThread).mockRejectedValueOnce(Object.assign(new Error("Incorrect API key provided: sk-abc"), { status: 401 }));
    render(<ThreadSummary threadId="t1" accountId="acc1" messages={two} />);

    expect(await screen.findByText("La chiave non è valida o è scaduta.")).toBeInTheDocument();
    expect(screen.queryByText(/Incorrect API key/)).toBeNull();
  });

  it("summarizes again when a new message arrives in the open thread", async () => {
    const { rerender } = render(<ThreadSummary threadId="t1" accountId="acc1" messages={two} />);
    await screen.findByText("Anna propone giovedì, Mario conferma.");

    rerender(<ThreadSummary threadId="t1" accountId="acc1" messages={[...two]} />);
    await act(async () => {});
    expect(summarizeThread).toHaveBeenCalledTimes(1);

    vi.mocked(summarizeThread).mockResolvedValue("Ora con il terzo messaggio.");
    rerender(<ThreadSummary threadId="t1" accountId="acc1" messages={[...two, createMockDbMessage({ id: "m3" })]} />);

    expect(await screen.findByText("Ora con il terzo messaggio.")).toBeInTheDocument();
    expect(summarizeThread).toHaveBeenCalledTimes(2);
  });

  it("stops the request when the thread is closed", async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(summarizeThread).mockImplementation((_t, _a, _m, opts) => {
      signal = opts?.signal;
      return new Promise(() => {});
    });
    const { unmount } = render(<ThreadSummary threadId="t1" accountId="acc1" messages={two} />);
    await waitFor(() => expect(signal).toBeDefined());

    unmount();

    expect(signal?.aborted).toBe(true);
  });
});
