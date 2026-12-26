import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const { openUrl } = vi.hoisted(() => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

import {
  CHATGPT_PLAN_PAUSE_MS,
  clearChatGptPlanPause,
  getChatGptPlanPause,
  pauseChatGptPlan,
  resetChatGptPlanPauses,
} from "@/services/ai/chatgpt/pause";
import { resetAiStatusStore, useAiStatusStore } from "@/stores/aiStatusStore";
import { AiFallbackNotice } from "./AiFallbackNotice";
import { ChatGptPlanNotice } from "./ChatGptPlanNotice";

const limit = {
  reason: "usage_limit" as const,
  code: "QUOTA_EXCEEDED" as const,
  message: "Hai raggiunto il limite di utilizzo del piano ChatGPT.",
};
const notEligible = {
  reason: "not_eligible" as const,
  code: "AUTH_ERROR" as const,
  message: "Il tuo account ChatGPT non può usare il piano da altre app.",
};
const T0 = 1_000_000;

const notice = () => screen.queryByRole("status", { name: "ChatGPT" });

beforeEach(() => {
  vi.clearAllMocks();
  openUrl.mockResolvedValue(undefined);
  resetChatGptPlanPauses();
  resetAiStatusStore();
});

describe("ChatGptPlanNotice", () => {
  it("shows nothing while the plan works", () => {
    const { container } = render(<ChatGptPlanNotice />);

    expect(container).toBeEmptyDOMElement();
  });

  it("says the limit is reached, under ChatGPT's name, with the usage page as the main action", async () => {
    render(<ChatGptPlanNotice />);

    act(() => pauseChatGptPlan("c1", limit, T0));

    const card = within(notice()!);
    expect(card.getByText("ChatGPT")).toBeInTheDocument();
    expect(card.getByText("Limite di utilizzo raggiunto")).toBeInTheDocument();
    expect(card.getByText(/il limite del tuo piano e quello fissato per questa app/)).toBeInTheDocument();
    const [close, manage] = card.getAllByRole("button");
    expect(close).toHaveTextContent("Chiudi");
    expect(manage).toHaveTextContent("Gestisci utilizzo");
    // The main action is the one that stands out.
    expect(manage!.className).toContain("bg-accent");
    expect(close!.className).not.toContain("bg-accent");

    fireEvent.click(manage!);

    await waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://chatgpt.com/settings/usage"));
    expect(notice()).toBeNull();
    // Reading about the limit does not lift it.
    expect(getChatGptPlanPause("c1", T0)).not.toBeNull();
  });

  it("stays until it is closed, and does not come back at every request that finds the same limit", () => {
    render(<ChatGptPlanNotice />);
    act(() => pauseChatGptPlan("c1", limit, T0));

    fireEvent.click(screen.getByRole("button", { name: "Chiudi" }));
    expect(notice()).toBeNull();

    act(() => pauseChatGptPlan("c1", limit, T0 + CHATGPT_PLAN_PAUSE_MS));
    expect(notice()).toBeNull();
  });

  it("gives the reason, and no link to the usage page, when the plan cannot be used at all", () => {
    render(<ChatGptPlanNotice />);

    act(() => pauseChatGptPlan("c1", notEligible, T0));

    const card = within(notice()!);
    expect(card.getByText("Il piano ChatGPT non si può usare")).toBeInTheDocument();
    expect(card.getByText(notEligible.message)).toBeInTheDocument();
    expect(card.queryByRole("button", { name: "Gestisci utilizzo" })).toBeNull();
    expect(card.getByRole("button", { name: "Chiudi" })).toBeInTheDocument();
  });

  it("goes away when the plan works again", () => {
    render(<ChatGptPlanNotice />);
    act(() => pauseChatGptPlan("c1", limit, T0));

    act(() => clearChatGptPlanPause("c1"));

    expect(notice()).toBeNull();
  });
});

describe("where the notice is shown", () => {
  it("comes with the notice about who answered, in every window that has that one", () => {
    render(<AiFallbackNotice />);

    act(() => {
      pauseChatGptPlan("c1", limit, T0);
      useAiStatusStore.getState().report({
        feature: "thread_summary",
        tier: "interactive",
        servedBy: { accountId: "b", label: "Gemini", kind: "gemini", model: "gemini-3.8-flash" },
        fellBack: true,
        first: { accountId: "c1", label: "ChatGPT", model: "gpt" },
      });
    });

    // Both: one says who answered instead, the other why and what to do.
    expect(screen.getByText("Limite di utilizzo raggiunto")).toBeInTheDocument();
    expect(screen.getByText(/Ha risposto Gemini/)).toBeInTheDocument();

    // Closing one leaves the other.
    fireEvent.click(screen.getByText(/Ha risposto Gemini/));
    expect(screen.queryByText(/Ha risposto Gemini/)).toBeNull();
    expect(screen.getByText("Limite di utilizzo raggiunto")).toBeInTheDocument();
  });

  it("is shown also when no other step answered", () => {
    render(<AiFallbackNotice />);

    act(() => pauseChatGptPlan("c1", limit, T0));

    expect(screen.getByText("Limite di utilizzo raggiunto")).toBeInTheDocument();
  });
});
