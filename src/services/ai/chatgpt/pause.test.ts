import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHATGPT_PLAN_PAUSE_MS,
  clearChatGptPlanPause,
  dismissChatGptPlanNotice,
  getChatGptPlanNotice,
  getChatGptPlanPause,
  onChatGptPlanPauseChanged,
  pauseChatGptPlan,
  resetChatGptPlanPauses,
} from "./pause";

const limit = { reason: "usage_limit" as const, code: "QUOTA_EXCEEDED" as const, message: "Limite raggiunto." };
const notEligible = { reason: "not_eligible" as const, code: "AUTH_ERROR" as const, message: "Serve un piano." };
const T0 = 1_000_000;
const HOUR = 60 * 60_000;

beforeEach(() => resetChatGptPlanPauses());

describe("the pause of a ChatGPT plan", () => {
  it("lasts ten minutes from the answer that caused it, for that account only", () => {
    pauseChatGptPlan("a", limit, T0);

    expect(getChatGptPlanPause("a", T0)).toMatchObject({ ...limit, since: T0, until: T0 + CHATGPT_PLAN_PAUSE_MS });
    expect(getChatGptPlanPause("a", T0 + CHATGPT_PLAN_PAUSE_MS - 1)).not.toBeNull();
    expect(getChatGptPlanPause("a", T0 + CHATGPT_PLAN_PAUSE_MS)).toBeNull();
    expect(getChatGptPlanPause("b", T0)).toBeNull();
    expect(CHATGPT_PLAN_PAUSE_MS).toBe(10 * 60_000);
  });

  it("gives the same object back until something changes, so a view can subscribe to it", () => {
    pauseChatGptPlan("a", limit, T0);

    expect(getChatGptPlanPause("a", T0)).toBe(getChatGptPlanPause("a", T0 + 1));
  });

  it("can be lifted before its time", () => {
    pauseChatGptPlan("a", limit, T0);

    clearChatGptPlanPause("a");

    expect(getChatGptPlanPause("a", T0)).toBeNull();
  });

  it("tells who listens when a pause begins or is lifted, and not when nothing changed", () => {
    const listener = vi.fn();
    const stop = onChatGptPlanPauseChanged(listener);

    pauseChatGptPlan("a", limit, T0);
    expect(listener).toHaveBeenCalledTimes(1);
    clearChatGptPlanPause("a");
    expect(listener).toHaveBeenCalledTimes(2);
    clearChatGptPlanPause("a");
    expect(listener).toHaveBeenCalledTimes(2);

    stop();
    pauseChatGptPlan("a", limit, T0);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("the notice about a plan that cannot be used", () => {
  it("is raised by the first answer and can be closed", () => {
    expect(getChatGptPlanNotice()).toBeNull();

    pauseChatGptPlan("a", limit, T0);

    expect(getChatGptPlanNotice()).toMatchObject({ accountId: "a", reason: "usage_limit", message: "Limite raggiunto." });
    dismissChatGptPlanNotice();
    expect(getChatGptPlanNotice()).toBeNull();
    // Closing the notice does not let requests through.
    expect(getChatGptPlanPause("a", T0)).not.toBeNull();
  });

  it("does not come back each time the same state is found again", () => {
    pauseChatGptPlan("a", limit, T0);
    dismissChatGptPlanNotice();

    // The request let through at the end of each pause finds the limit still there.
    for (let i = 1; i <= 5; i++) pauseChatGptPlan("a", limit, T0 + i * CHATGPT_PLAN_PAUSE_MS);

    expect(getChatGptPlanNotice()).toBeNull();
  });

  it("comes back for another reason, after hours, or once the plan had worked again", () => {
    pauseChatGptPlan("a", limit, T0);
    dismissChatGptPlanNotice();

    pauseChatGptPlan("a", notEligible, T0 + 1);
    expect(getChatGptPlanNotice()?.reason).toBe("not_eligible");
    dismissChatGptPlanNotice();

    pauseChatGptPlan("a", notEligible, T0 + 7 * HOUR);
    expect(getChatGptPlanNotice()).not.toBeNull();
    dismissChatGptPlanNotice();

    clearChatGptPlanPause("a");
    pauseChatGptPlan("a", notEligible, T0 + 7 * HOUR + 1);
    expect(getChatGptPlanNotice()).not.toBeNull();
  });

  it("goes away with the pause it was about", () => {
    pauseChatGptPlan("a", limit, T0);
    pauseChatGptPlan("b", limit, T0);

    clearChatGptPlanPause("a");
    expect(getChatGptPlanNotice()?.accountId).toBe("b");
    clearChatGptPlanPause("b");
    expect(getChatGptPlanNotice()).toBeNull();
  });
});
