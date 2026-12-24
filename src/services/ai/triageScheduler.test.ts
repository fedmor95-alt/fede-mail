import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const { runTriage, isTriageWanted, isAiFeatureUsable, featureListeners, categorizeNewThreads, backfillUncategorizedThreads } = vi.hoisted(() => ({
  runTriage: vi.fn(),
  isTriageWanted: vi.fn(),
  isAiFeatureUsable: vi.fn(),
  featureListeners: new Set<() => void>(),
  categorizeNewThreads: vi.fn(),
  backfillUncategorizedThreads: vi.fn(),
}));

vi.mock("./triage", () => ({ runTriage, isTriageWanted }));
vi.mock("./features", () => ({
  isAiFeatureUsable,
  onAiFeaturesChanged: (listener: () => void) => {
    featureListeners.add(listener);
    return () => featureListeners.delete(listener);
  },
}));
vi.mock("./categorizationManager", () => ({ categorizeNewThreads }));
vi.mock("@/services/categorization/backfillService", () => ({ backfillUncategorizedThreads }));

import {
  TRIAGE_BACKLOG_DELAY_MS,
  TRIAGE_DEBOUNCE_MS,
  TRIAGE_FAILURE_PAUSE_MS,
  TRIAGE_MAX_WAIT_MS,
  TRIAGE_MIN_GAP_MS,
  TRIAGE_STARTUP_DELAY_MS,
  startTriageScheduler,
  stopTriageScheduler,
} from "./triageScheduler";
import { useAccountStore } from "@/stores/accountStore";

const done = { status: "done", processed: 3, batches: 1, more: false };
const idle = { status: "idle", processed: 0, batches: 0, more: false };

function syncDone() {
  window.dispatchEvent(new Event("velo-sync-done"));
}

/** Starts the scheduler and lets its first (startup) run finish. */
async function startAndSettle() {
  startTriageScheduler();
  await vi.advanceTimersByTimeAsync(TRIAGE_STARTUP_DELAY_MS);
  expect(runTriage).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(TRIAGE_MIN_GAP_MS);
  runTriage.mockClear();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  featureListeners.clear();
  runTriage.mockResolvedValue(idle);
  isTriageWanted.mockResolvedValue(true);
  isAiFeatureUsable.mockResolvedValue(true);
  categorizeNewThreads.mockResolvedValue(undefined);
  backfillUncategorizedThreads.mockResolvedValue(0);
  useAccountStore.setState({ accounts: [] });
});

afterEach(() => {
  stopTriageScheduler();
  vi.useRealTimers();
});

describe("triage scheduler", () => {
  it("runs once shortly after startup, not at once", async () => {
    startTriageScheduler();

    await vi.advanceTimersByTimeAsync(TRIAGE_STARTUP_DELAY_MS - 1);
    expect(runTriage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(runTriage).toHaveBeenCalledTimes(1);
  });

  it("runs a few seconds after a sync ends, whatever the account type", async () => {
    await startAndSettle();

    syncDone();
    await vi.advanceTimersByTimeAsync(TRIAGE_DEBOUNCE_MS - 1);
    expect(runTriage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(runTriage).toHaveBeenCalledTimes(1);
  });

  it("gathers a burst of sync events into one run", async () => {
    await startAndSettle();

    for (let i = 0; i < 5; i++) {
      syncDone();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(runTriage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(TRIAGE_DEBOUNCE_MS);
    expect(runTriage).toHaveBeenCalledTimes(1);
  });

  it("is not put off forever by a steady stream of events", async () => {
    await startAndSettle();

    for (let elapsed = 0; elapsed < TRIAGE_MAX_WAIT_MS; elapsed += 2_000) {
      syncDone();
      await vi.advanceTimersByTimeAsync(2_000);
    }

    expect(runTriage).toHaveBeenCalledTimes(1);
  });

  it("leaves a gap between two runs", async () => {
    startTriageScheduler();
    await vi.advanceTimersByTimeAsync(TRIAGE_STARTUP_DELAY_MS);
    expect(runTriage).toHaveBeenCalledTimes(1);

    syncDone();
    await vi.advanceTimersByTimeAsync(TRIAGE_DEBOUNCE_MS);
    expect(runTriage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(TRIAGE_MIN_GAP_MS - TRIAGE_DEBOUNCE_MS);
    expect(runTriage).toHaveBeenCalledTimes(2);
  });

  it("runs one at a time: a sync that ends during a run gets its own run afterwards", async () => {
    await startAndSettle();
    let finish: (result: unknown) => void = () => {};
    runTriage.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));

    syncDone();
    await vi.advanceTimersByTimeAsync(TRIAGE_DEBOUNCE_MS);
    expect(runTriage).toHaveBeenCalledTimes(1);

    syncDone();
    syncDone();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(runTriage).toHaveBeenCalledTimes(1);

    finish(done);
    await vi.advanceTimersByTimeAsync(TRIAGE_MIN_GAP_MS);
    expect(runTriage).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(runTriage).toHaveBeenCalledTimes(2);
  });

  it("comes back by itself while threads are still waiting, and stops when there are none", async () => {
    await startAndSettle();
    runTriage.mockResolvedValueOnce({ ...done, more: true }).mockResolvedValueOnce({ ...done, more: true }).mockResolvedValue(done);

    syncDone();
    await vi.advanceTimersByTimeAsync(TRIAGE_DEBOUNCE_MS);
    expect(runTriage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(TRIAGE_BACKLOG_DELAY_MS);
    expect(runTriage).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(TRIAGE_BACKLOG_DELAY_MS);
    expect(runTriage).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(runTriage).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["a failed run", { status: "failed", processed: 0, batches: 1, more: true, error: "NETWORK_ERROR" }],
    ["the day's limit", { status: "no_budget", processed: 0, batches: 0, more: true }],
  ])("leaves the model alone for a while after %s", async (_name, result) => {
    await startAndSettle();
    runTriage.mockResolvedValueOnce(result);

    syncDone();
    await vi.advanceTimersByTimeAsync(TRIAGE_DEBOUNCE_MS);
    expect(runTriage).toHaveBeenCalledTimes(1);

    // No retry by itself, and a new sync does not shorten the pause.
    await vi.advanceTimersByTimeAsync(60_000);
    syncDone();
    await vi.advanceTimersByTimeAsync(TRIAGE_FAILURE_PAUSE_MS - 60_000 - 1);
    expect(runTriage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(runTriage).toHaveBeenCalledTimes(2);
  });

  it("survives a run that throws", async () => {
    await startAndSettle();
    vi.spyOn(console, "error").mockImplementation(() => {});
    runTriage.mockRejectedValueOnce(new Error("boom"));

    syncDone();
    await vi.advanceTimersByTimeAsync(TRIAGE_DEBOUNCE_MS);
    expect(runTriage).toHaveBeenCalledTimes(1);

    syncDone();
    await vi.advanceTimersByTimeAsync(TRIAGE_FAILURE_PAUSE_MS);
    expect(runTriage).toHaveBeenCalledTimes(2);
  });

  it("runs soon after a switch is turned on, even during a pause", async () => {
    await startAndSettle();
    runTriage.mockResolvedValueOnce({ status: "no_budget", processed: 0, batches: 0, more: true });
    syncDone();
    await vi.advanceTimersByTimeAsync(TRIAGE_DEBOUNCE_MS);
    expect(runTriage).toHaveBeenCalledTimes(1);

    for (const listener of featureListeners) listener();
    await vi.advanceTimersByTimeAsync(TRIAGE_DEBOUNCE_MS);

    expect(runTriage).toHaveBeenCalledTimes(2);
  });

  it("starts once, and stops listening when stopped", async () => {
    startTriageScheduler();
    startTriageScheduler();
    await vi.advanceTimersByTimeAsync(TRIAGE_STARTUP_DELAY_MS + TRIAGE_MIN_GAP_MS);
    expect(runTriage).toHaveBeenCalledTimes(1);

    stopTriageScheduler();
    expect(featureListeners.size).toBe(0);
    syncDone();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(runTriage).toHaveBeenCalledTimes(1);
  });

  it("drops a run that was waiting when stopped", async () => {
    startTriageScheduler();
    await vi.advanceTimersByTimeAsync(TRIAGE_STARTUP_DELAY_MS - 1_000);

    stopTriageScheduler();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(runTriage).not.toHaveBeenCalled();
  });

  describe("AI categories for IMAP accounts", () => {
    const account = (id: string, provider: string, isActive = true) => ({
      id,
      email: `${id}@example.com`,
      displayName: null,
      avatarUrl: null,
      isActive,
      provider,
    });

    /** Records the order in which the three steps of a run happen. */
    function recordOrder(): string[] {
      const order: string[] = [];
      backfillUncategorizedThreads.mockImplementation(async (id: string) => {
        order.push(`rules:${id}`);
        return 0;
      });
      runTriage.mockImplementation(async () => {
        order.push("triage");
        return idle;
      });
      categorizeNewThreads.mockImplementation(async (id: string) => {
        order.push(`ai:${id}`);
      });
      return order;
    }

    // The triage leaves out Promotions and Social only for threads that
    // already have a category: IMAP mail gets its own here, not in the sync.
    it("gives the new threads of active IMAP accounts their rule category before the triage, and asks the model after it", async () => {
      useAccountStore.setState({
        accounts: [account("gmail1", "gmail_api"), account("imap1", "imap"), account("imap2", "imap"), account("spento", "imap", false)],
      });
      const order = recordOrder();
      await startAndSettle();
      order.length = 0;

      syncDone();
      await vi.advanceTimersByTimeAsync(TRIAGE_DEBOUNCE_MS);

      // Gmail accounts are categorized inside their own sync.
      expect(order).toEqual(["rules:imap1", "rules:imap2", "triage", "ai:imap1", "ai:imap2"]);
      expect(isAiFeatureUsable).toHaveBeenCalledWith("auto_categorize");
    });

    it("still gives the rule categories before the triage when AI categories are off", async () => {
      useAccountStore.setState({ accounts: [account("imap1", "imap")] });
      isAiFeatureUsable.mockResolvedValue(false);
      const order = recordOrder();

      startTriageScheduler();
      await vi.advanceTimersByTimeAsync(TRIAGE_STARTUP_DELAY_MS);

      expect(order).toEqual(["rules:imap1", "triage"]);
      expect(categorizeNewThreads).not.toHaveBeenCalled();
    });

    it("still categorizes when only AI categories are on", async () => {
      useAccountStore.setState({ accounts: [account("imap1", "imap")] });
      isTriageWanted.mockResolvedValue(false);
      const order = recordOrder();

      startTriageScheduler();
      await vi.advanceTimersByTimeAsync(TRIAGE_STARTUP_DELAY_MS);

      expect(order).toEqual(["rules:imap1", "triage", "ai:imap1"]);
    });

    it("categorizes nothing when neither the triage nor AI categories are wanted", async () => {
      useAccountStore.setState({ accounts: [account("imap1", "imap")] });
      isTriageWanted.mockResolvedValue(false);
      isAiFeatureUsable.mockResolvedValue(false);

      startTriageScheduler();
      await vi.advanceTimersByTimeAsync(TRIAGE_STARTUP_DELAY_MS);

      expect(runTriage).toHaveBeenCalledTimes(1);
      expect(backfillUncategorizedThreads).not.toHaveBeenCalled();
      expect(categorizeNewThreads).not.toHaveBeenCalled();
    });

    it("does not even check the switches when there is no IMAP account", async () => {
      useAccountStore.setState({ accounts: [account("gmail1", "gmail_api")] });

      startTriageScheduler();
      await vi.advanceTimersByTimeAsync(TRIAGE_STARTUP_DELAY_MS);

      expect(isAiFeatureUsable).not.toHaveBeenCalled();
      expect(isTriageWanted).not.toHaveBeenCalled();
      expect(backfillUncategorizedThreads).not.toHaveBeenCalled();
      expect(categorizeNewThreads).not.toHaveBeenCalled();
    });

    it("runs the triage even when the rule categories fail", async () => {
      useAccountStore.setState({ accounts: [account("imap1", "imap")] });
      vi.spyOn(console, "error").mockImplementation(() => {});
      backfillUncategorizedThreads.mockRejectedValue(new Error("db locked"));

      startTriageScheduler();
      await vi.advanceTimersByTimeAsync(TRIAGE_STARTUP_DELAY_MS);

      expect(runTriage).toHaveBeenCalledTimes(1);
      expect(categorizeNewThreads).toHaveBeenCalledTimes(1);
    });

    it("keeps the scheduler going when categorization fails", async () => {
      useAccountStore.setState({ accounts: [account("imap1", "imap")] });
      vi.spyOn(console, "error").mockImplementation(() => {});
      categorizeNewThreads.mockRejectedValueOnce(new Error("boom"));
      await startAndSettle();

      syncDone();
      await vi.advanceTimersByTimeAsync(TRIAGE_DEBOUNCE_MS);

      expect(runTriage).toHaveBeenCalledTimes(1);
      expect(categorizeNewThreads).toHaveBeenCalledTimes(2);
    });
  });
});
