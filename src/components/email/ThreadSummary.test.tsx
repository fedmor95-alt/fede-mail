import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

/** How long a thread must stay open before its summary starts by itself: none, except where that is what is tested. */
const dwell = vi.hoisted(() => ({ ms: 0 }));

vi.mock("@/services/ai/features", () => ({
  isAiFeatureUsable: vi.fn(),
  onAiFeaturesChanged: () => () => {},
}));
vi.mock("@/services/ai/router", () => ({ isAiAvailable: vi.fn() }));
vi.mock("@/services/ai/threadSummary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/ai/threadSummary")>();
  return {
    isLongThread: actual.isLongThread,
    parseThreadSummary: actual.parseThreadSummary,
    generateThreadSummary: vi.fn(),
    readSavedThreadSummary: vi.fn(),
    isSummaryCollapsed: vi.fn(),
    setSummaryCollapsed: vi.fn(),
  };
});
vi.mock("@/services/ai/dwell", () => ({
  get AUTOMATIC_DWELL_MS() {
    return dwell.ms;
  },
}));
vi.mock("@/services/db/aiResults", () => ({
  threadFingerprint: (messages: { id: string }[]) => `m${messages.length}:${messages[messages.length - 1]?.id ?? ""}`,
}));

import { ThreadSummary } from "./ThreadSummary";
import { isAiFeatureUsable } from "@/services/ai/features";
import { isAiAvailable } from "@/services/ai/router";
import {
  generateThreadSummary,
  isSummaryCollapsed,
  readSavedThreadSummary,
  setSummaryCollapsed,
  type ThreadSummaryOptions,
  type ThreadSummaryResult,
} from "@/services/ai/threadSummary";
import { AiError } from "@/services/ai/errors";
import { useAccountStore } from "@/stores/accountStore";
import { createMockDbMessage } from "@/test/mocks";

const short = (id: string) => createMockDbMessage({ id, body_text: "Va bene." });
const two = [short("m1"), short("m2")];
const three = [short("m1"), short("m2"), short("m3")];

const SUMMARY = "Di cosa si parla\n- Anna propone giovedì.\n- Mario conferma.\n\nDa fare\n- Mandare l'invito ad Anna entro venerdì.";

function written(text: string): ThreadSummaryResult {
  return { text, model: "claude-haiku-5-5", servedBy: "Claude", cached: false };
}

beforeEach(() => {
  vi.clearAllMocks();
  dwell.ms = 0;
  vi.mocked(isAiFeatureUsable).mockResolvedValue(true);
  vi.mocked(isAiAvailable).mockResolvedValue(true);
  vi.mocked(generateThreadSummary).mockResolvedValue(written(SUMMARY));
  vi.mocked(readSavedThreadSummary).mockResolvedValue(null);
  vi.mocked(isSummaryCollapsed).mockResolvedValue(false);
  vi.mocked(setSummaryCollapsed).mockResolvedValue();
  useAccountStore.setState({
    accounts: [{ id: "acc1", email: "io@example.com", displayName: "Federico", avatarUrl: null, isActive: true }],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ThreadSummary", () => {
  describe("when it starts by itself", () => {
    it("summarizes a long conversation and shows the two lists, labelled as AI", async () => {
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);

      expect(await screen.findByText("Anna propone giovedì.")).toBeInTheDocument();
      expect(screen.getByText("Mario conferma.")).toBeInTheDocument();
      expect(screen.getByText("Di cosa si parla")).toBeInTheDocument();
      expect(screen.getByText("Da fare")).toBeInTheDocument();
      expect(screen.getByText("Mandare l'invito ad Anna entro venerdì.").tagName).toBe("LI");
      expect(screen.getByText(/AI · può contenere errori/)).toBeInTheDocument();
      expect(isAiFeatureUsable).toHaveBeenCalledWith("thread_summary");
      expect(generateThreadSummary).toHaveBeenCalledTimes(1);
      expect(generateThreadSummary).toHaveBeenCalledWith(
        "t1",
        "acc1",
        three,
        expect.objectContaining({ force: false, reader: "Federico <io@example.com>" }),
      );
    });

    it("says who answered in the tooltip of the AI label", async () => {
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await screen.findByText("Anna propone giovedì.");

      expect(screen.getByText(/AI · può contenere errori/)).toHaveAttribute(
        "title",
        "Generato dall'AI: può contenere errori\nScritto da: Claude · Claude Haiku 5.5",
      );
    });

    it("leaves out the 'Da fare' part when nothing is asked", async () => {
      vi.mocked(generateThreadSummary).mockResolvedValue(written("Di cosa si parla\n- Solo un aggiornamento."));
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);

      expect(await screen.findByText("Solo un aggiornamento.")).toBeInTheDocument();
      expect(screen.queryByText("Da fare")).toBeNull();
    });

    it("counts as long a conversation of one message with a lot of text", async () => {
      const big = [createMockDbMessage({ id: "m1", body_text: "parola ".repeat(500) })];
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={big} />);

      await screen.findByText("Anna propone giovedì.");
      expect(generateThreadSummary).toHaveBeenCalledTimes(1);
    });

    it("offers only the quiet button for a short conversation", async () => {
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={two} />);

      expect(await screen.findByRole("button", { name: /Riassumi/ })).toBeInTheDocument();
      expect(generateThreadSummary).not.toHaveBeenCalled();
      expect(screen.queryByText("Riassunto")).toBeNull();
    });

    it("offers only the quiet button when the automatic summary is switched off", async () => {
      vi.mocked(isAiFeatureUsable).mockResolvedValue(false);
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);

      expect(await screen.findByRole("button", { name: /Riassumi/ })).toBeInTheDocument();
      expect(generateThreadSummary).not.toHaveBeenCalled();
    });
  });

  describe("waiting before it starts by itself", () => {
    beforeEach(() => {
      dwell.ms = 700;
    });

    /** Lets the saved summary be read (promises only), then switches to fake time. */
    async function settle() {
      await waitFor(() => expect(readSavedThreadSummary).toHaveBeenCalled());
      await act(async () => {});
    }

    it("asks nothing for a thread the user only passes through", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const { unmount } = render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await settle();

      // (Not 699: the clock also moved a little while the saved summary was read.)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      expect(generateThreadSummary).not.toHaveBeenCalled();
      unmount();
      await vi.advanceTimersByTimeAsync(5_000);

      expect(generateThreadSummary).not.toHaveBeenCalled();
    });

    it("summarizes only the thread the user stops on when going through several", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const { rerender } = render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await settle();
      for (const id of ["t2", "t3", "t4"]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(300);
        });
        rerender(<ThreadSummary threadId={id} accountId="acc1" messages={three} />);
        await act(async () => {});
      }
      expect(generateThreadSummary).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(700);
      });

      expect(generateThreadSummary).toHaveBeenCalledTimes(1);
      expect(vi.mocked(generateThreadSummary).mock.calls[0]?.[0]).toBe("t4");
      expect(screen.getByText("Anna propone giovedì.")).toBeInTheDocument();
    });

    it("keeps the card's place while it waits, and shows a saved summary at once", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await settle();

      // No "Riassumi" button flashing, no jump when the text arrives.
      expect(screen.getByText("Riassunto")).toBeInTheDocument();
      expect(screen.getByRole("status", { name: "Sto scrivendo il riassunto" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Riassumi/ })).toBeNull();
      expect(generateThreadSummary).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(700);
      });
      expect(generateThreadSummary).toHaveBeenCalledTimes(1);
    });

    // The pop-out window of a conversation does not hear that a switch was
    // turned off in the main window: it asks again before it starts.
    it("does not start by itself when the switch was turned off after this window looked", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await settle();
      vi.mocked(isAiFeatureUsable).mockResolvedValue(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(700);
      });

      expect(generateThreadSummary).not.toHaveBeenCalled();
      // The summary can still be asked for by hand.
      expect(screen.getByRole("button", { name: /Riassumi/ })).toBeInTheDocument();
    });

    it("tells the service that nobody asked, and falls back to the button at the daily limit", async () => {
      dwell.ms = 0;
      vi.mocked(generateThreadSummary).mockRejectedValueOnce(new AiError("DAILY_LIMIT"));
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);

      const button = await screen.findByRole("button", { name: /Riassumi/ });
      expect(vi.mocked(generateThreadSummary).mock.calls[0]?.[3]).toMatchObject({ automatic: true });
      expect(screen.queryByText(/limite/)).toBeNull();

      fireEvent.click(button);
      expect(await screen.findByText("Anna propone giovedì.")).toBeInTheDocument();
      expect(vi.mocked(generateThreadSummary).mock.calls[1]?.[3]?.automatic).toBeFalsy();
    });

    it("does not wait when the user asks for the summary", async () => {
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={two} />);

      fireEvent.click(await screen.findByRole("button", { name: /Riassumi/ }));

      expect(generateThreadSummary).toHaveBeenCalledTimes(1);
    });
  });

  describe("the quiet button", () => {
    it("summarizes on request", async () => {
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={two} />);

      fireEvent.click(await screen.findByRole("button", { name: /Riassumi/ }));

      expect(await screen.findByText("Anna propone giovedì.")).toBeInTheDocument();
      expect(generateThreadSummary).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("button", { name: /^✦ Riassumi$/ })).toBeNull();
    });
  });

  it("shows nothing when AI is off or no account can answer", async () => {
    vi.mocked(isAiAvailable).mockResolvedValue(false);
    vi.mocked(isAiFeatureUsable).mockResolvedValue(false);
    const { container } = render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
    await act(async () => {});

    expect(container).toBeEmptyDOMElement();
    expect(isAiAvailable).toHaveBeenCalledWith("interactive");
    expect(generateThreadSummary).not.toHaveBeenCalled();
    expect(readSavedThreadSummary).not.toHaveBeenCalled();
  });

  it("shows nothing while the conversation is still loading", async () => {
    const { container } = render(<ThreadSummary threadId="t1" accountId="acc1" messages={[]} />);
    await act(async () => {});

    expect(container).toBeEmptyDOMElement();
    expect(generateThreadSummary).not.toHaveBeenCalled();
  });

  describe("while it is being written", () => {
    function hold() {
      let finish: (result: ThreadSummaryResult) => void = () => {};
      let options: ThreadSummaryOptions = {};
      vi.mocked(generateThreadSummary).mockImplementation((_t, _a, _m, opts) => {
        options = opts ?? {};
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
      return { finish: (r: ThreadSummaryResult) => finish(r), options: () => options };
    }

    it("shows a skeleton, not a blocking wait, then the text as it arrives", async () => {
      const held = hold();
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);

      expect(await screen.findByRole("status", { name: "Sto scrivendo il riassunto" })).toBeInTheDocument();
      expect(screen.queryByTitle("Rigenera il riassunto")).toBeNull();
      await waitFor(() => expect(generateThreadSummary).toHaveBeenCalled());

      act(() => held.options().onDelta?.("Di cosa si parla\n- Anna prop"));
      act(() => held.options().onDelta?.("one giovedì."));
      expect(screen.getByText("Anna propone giovedì.")).toBeInTheDocument();
      expect(screen.queryByRole("status")).toBeNull();

      await act(async () => held.finish(written(SUMMARY)));
      expect(screen.getByText("Mario conferma.")).toBeInTheDocument();
      expect(screen.getByTitle("Rigenera il riassunto")).toBeInTheDocument();
    });

    it("does not show a title that is still arriving as if it were a point", async () => {
      const held = hold();
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await waitFor(() => expect(generateThreadSummary).toHaveBeenCalled());
      const shownLines = () => screen.queryAllByRole("listitem").map((li) => li.textContent);

      // The first title, half-written: the skeleton stays, no bullet says "Di cosa".
      act(() => held.options().onDelta?.("Di cosa"));
      expect(shownLines()).toEqual([]);
      expect(screen.getByRole("status")).toBeInTheDocument();

      act(() => held.options().onDelta?.(" si parla\n- Anna propone giovedì.\n\nDa f"));
      expect(shownLines()).toEqual(["Anna propone giovedì."]);
      expect(screen.queryByText("Da fare")).toBeNull();

      // "Nessuna" under "Da fare" means there is nothing to do: it never shows, not even its first letters.
      act(() => held.options().onDelta?.("are\n- Ness"));
      expect(shownLines()).toEqual(["Anna propone giovedì."]);
      expect(screen.queryByText("Da fare")).toBeNull();
      act(() => held.options().onDelta?.("una.\n- Mandare l'invito ad Anna."));
      expect(shownLines()).toEqual(["Anna propone giovedì.", "Mandare l'invito ad Anna."]);
      expect(screen.getByText("Da fare")).toBeInTheDocument();
    });

    it("starts over when another model takes over", async () => {
      const held = hold();
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await waitFor(() => expect(generateThreadSummary).toHaveBeenCalled());

      act(() => held.options().onDelta?.("- Prima metà"));
      expect(screen.getByText("Prima metà")).toBeInTheDocument();

      act(() => held.options().onRestart?.());
      expect(screen.queryByText("Prima metà")).toBeNull();
      expect(screen.getByRole("status")).toBeInTheDocument();

      act(() => held.options().onDelta?.("- Da capo"));
      expect(screen.getByText("Da capo")).toBeInTheDocument();
    });

    it("stops the request when the thread is closed", async () => {
      const held = hold();
      const { unmount } = render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await waitFor(() => expect(held.options().signal).toBeDefined());

      unmount();

      expect(held.options().signal?.aborted).toBe(true);
    });
  });

  describe("a saved summary", () => {
    it("is shown without asking the model again", async () => {
      vi.mocked(readSavedThreadSummary).mockResolvedValue({ text: SUMMARY, model: "qwen3", current: true });
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={two} />);

      expect(await screen.findByText("Anna propone giovedì.")).toBeInTheDocument();
      expect(generateThreadSummary).not.toHaveBeenCalled();
      expect(readSavedThreadSummary).toHaveBeenCalledWith("acc1", "t1", two);
      expect(screen.queryByText(/Ci sono nuovi messaggi/)).toBeNull();
      expect(screen.getByText(/AI · può contenere errori/)).toHaveAttribute(
        "title",
        "Generato dall'AI: può contenere errori\nScritto da: qwen3",
      );
    });

    it("that is out of date says so and is refreshed on click when the automatic summary is off", async () => {
      vi.mocked(isAiFeatureUsable).mockResolvedValue(false);
      vi.mocked(readSavedThreadSummary).mockResolvedValue({ text: "- Vecchio riassunto.", model: "qwen3", current: false });
      vi.mocked(generateThreadSummary).mockResolvedValue(written("- Nuovo riassunto."));
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);

      expect(await screen.findByText(/Ci sono nuovi messaggi\./)).toBeInTheDocument();
      expect(screen.getByText("Vecchio riassunto.")).toBeInTheDocument();
      expect(generateThreadSummary).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Aggiorna il riassunto" }));

      expect(await screen.findByText("Nuovo riassunto.")).toBeInTheDocument();
      expect(screen.queryByText(/Ci sono nuovi messaggi/)).toBeNull();
      expect(generateThreadSummary).toHaveBeenCalledWith("t1", "acc1", three, expect.objectContaining({ force: false }));
    });

    it("that is out of date is refreshed by itself when the automatic summary is on", async () => {
      vi.mocked(readSavedThreadSummary).mockResolvedValue({ text: "- Vecchio riassunto.", model: "qwen3", current: false });
      let finish: (result: ThreadSummaryResult) => void = () => {};
      vi.mocked(generateThreadSummary).mockImplementation(() => new Promise((resolve) => (finish = resolve)));
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);

      expect(await screen.findByText("Ci sono nuovi messaggi: aggiorno il riassunto…")).toBeInTheDocument();
      // The old one stays readable while the new one is on its way.
      expect(screen.getByText("Vecchio riassunto.")).toBeInTheDocument();

      await act(async () => finish(written("- Nuovo riassunto.")));

      expect(screen.getByText("Nuovo riassunto.")).toBeInTheDocument();
      expect(screen.queryByText("Vecchio riassunto.")).toBeNull();
      expect(screen.queryByText(/Ci sono nuovi messaggi/)).toBeNull();
      expect(generateThreadSummary).toHaveBeenCalledTimes(1);
    });
  });

  describe("when a message arrives in the open thread", () => {
    it("says so and refreshes by itself when the automatic summary is on", async () => {
      const { rerender } = render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await screen.findByText("Anna propone giovedì.");

      // The same messages again (a re-render): nothing happens.
      rerender(<ThreadSummary threadId="t1" accountId="acc1" messages={[...three]} />);
      await act(async () => {});
      expect(generateThreadSummary).toHaveBeenCalledTimes(1);

      const four = [...three, short("m4")];
      vi.mocked(readSavedThreadSummary).mockResolvedValue({ text: SUMMARY, model: "claude-haiku-5-5", current: false });
      vi.mocked(generateThreadSummary).mockResolvedValue(written("- Ora con il quarto messaggio."));
      rerender(<ThreadSummary threadId="t1" accountId="acc1" messages={four} />);

      expect(await screen.findByText("Ora con il quarto messaggio.")).toBeInTheDocument();
      expect(generateThreadSummary).toHaveBeenCalledTimes(2);
      expect(generateThreadSummary).toHaveBeenLastCalledWith("t1", "acc1", four, expect.objectContaining({ force: false }));
      expect(screen.queryByText(/Ci sono nuovi messaggi/)).toBeNull();
    });

    it("waits for a click when the summary was asked by hand", async () => {
      const { rerender } = render(<ThreadSummary threadId="t1" accountId="acc1" messages={[short("m1")]} />);
      fireEvent.click(await screen.findByRole("button", { name: /Riassumi/ }));
      await screen.findByText("Anna propone giovedì.");

      vi.mocked(readSavedThreadSummary).mockResolvedValue({ text: SUMMARY, model: "claude-haiku-5-5", current: false });
      rerender(<ThreadSummary threadId="t1" accountId="acc1" messages={two} />);

      expect(await screen.findByText(/Ci sono nuovi messaggi\./)).toBeInTheDocument();
      expect(generateThreadSummary).toHaveBeenCalledTimes(1);
    });
  });

  describe("another thread", () => {
    it("starts from nothing: the summary of the previous one is not shown", async () => {
      const { rerender } = render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await screen.findByText("Anna propone giovedì.");

      vi.mocked(isAiFeatureUsable).mockResolvedValue(false);
      rerender(<ThreadSummary threadId="t2" accountId="acc1" messages={two} />);

      expect(screen.queryByText("Anna propone giovedì.")).toBeNull();
      expect(await screen.findByRole("button", { name: /Riassumi/ })).toBeInTheDocument();
      expect(readSavedThreadSummary).toHaveBeenLastCalledWith("acc1", "t2", two);
    });
  });

  describe("regenerate", () => {
    it("asks for a new summary even though the saved one is valid", async () => {
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await screen.findByText("Anna propone giovedì.");
      vi.mocked(generateThreadSummary).mockResolvedValue(written("- Seconda versione."));

      fireEvent.click(screen.getByTitle("Rigenera il riassunto"));

      expect(await screen.findByText("Seconda versione.")).toBeInTheDocument();
      expect(generateThreadSummary).toHaveBeenLastCalledWith("t1", "acc1", three, expect.objectContaining({ force: true }));
    });
  });

  describe("errors", () => {
    it("are explained in Italian with a way to retry, and do not retry by themselves", async () => {
      vi.mocked(generateThreadSummary).mockRejectedValueOnce(new AiError("AUTH_ERROR"));
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);

      expect(await screen.findByRole("alert")).toHaveTextContent("La chiave non è valida o è scaduta.");
      expect(screen.getByRole("button", { name: "Apri le impostazioni AI" })).toBeInTheDocument();
      await act(async () => {});
      expect(generateThreadSummary).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: "Riprova" }));

      expect(await screen.findByText("Anna propone giovedì.")).toBeInTheDocument();
      expect(screen.queryByText(/La chiave non è valida/)).toBeNull();
      expect(generateThreadSummary).toHaveBeenCalledTimes(2);
    });

    it("never show a provider's raw error text", async () => {
      vi.mocked(generateThreadSummary).mockRejectedValueOnce(
        Object.assign(new Error("Incorrect API key provided: sk-abc"), { status: 401 }),
      );
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);

      expect(await screen.findByText(/La chiave non è valida o è scaduta\./)).toBeInTheDocument();
      expect(screen.queryByText(/Incorrect API key/)).toBeNull();
    });

    it("keep the previous summary readable when regenerating fails", async () => {
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await screen.findByText("Anna propone giovedì.");
      vi.mocked(generateThreadSummary).mockRejectedValueOnce(new AiError("NETWORK_ERROR"));

      fireEvent.click(screen.getByTitle("Rigenera il riassunto"));

      expect(await screen.findByRole("button", { name: "Riprova" })).toBeInTheDocument();
      expect(screen.getByText("Anna propone giovedì.")).toBeInTheDocument();
    });
  });

  describe("closing the card", () => {
    it("hides the text and is remembered for the thread", async () => {
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);
      await screen.findByText("Anna propone giovedì.");

      fireEvent.click(screen.getByRole("button", { name: /Riassunto/ }));

      expect(screen.queryByText("Anna propone giovedì.")).toBeNull();
      expect(screen.getByRole("button", { name: /Riassunto/ })).toHaveAttribute("aria-expanded", "false");
      expect(setSummaryCollapsed).toHaveBeenCalledWith("acc1", "t1", true);

      fireEvent.click(screen.getByRole("button", { name: /Riassunto/ }));

      expect(screen.getByText("Anna propone giovedì.")).toBeInTheDocument();
      expect(setSummaryCollapsed).toHaveBeenLastCalledWith("acc1", "t1", false);
    });

    it("comes back closed, and a closed card does not ask the model for a refresh", async () => {
      vi.mocked(isSummaryCollapsed).mockResolvedValue(true);
      vi.mocked(readSavedThreadSummary).mockResolvedValue({ text: "- Vecchio riassunto.", model: "qwen3", current: false });
      vi.mocked(generateThreadSummary).mockResolvedValue(written("- Nuovo riassunto."));
      render(<ThreadSummary threadId="t1" accountId="acc1" messages={three} />);

      const toggle = await screen.findByRole("button", { name: /Riassunto/ });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByText("Vecchio riassunto.")).toBeNull();
      await act(async () => {});
      expect(generateThreadSummary).not.toHaveBeenCalled();

      // Opened again: now the refresh is worth its cost.
      fireEvent.click(toggle);

      expect(await screen.findByText("Nuovo riassunto.")).toBeInTheDocument();
      expect(generateThreadSummary).toHaveBeenCalledTimes(1);
    });
  });
});
