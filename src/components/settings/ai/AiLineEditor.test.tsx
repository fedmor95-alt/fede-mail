import { useState } from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { loadModelOptions } = vi.hoisted(() => ({ loadModelOptions: vi.fn() }));
vi.mock("./modelOptions", async () => {
  const actual = await vi.importActual<typeof import("./modelOptions")>("./modelOptions");
  return { ...actual, loadModelOptions };
});

import { AiLineEditor, reconcileRows } from "./AiLineEditor";
import { createMockAiAccountInfo as aiAccount } from "@/test/mocks";
import type { AiLineStep } from "@/services/ai/line";
import type { AiAccountInfo, AiTier } from "@/services/ai/types";

const claude = aiAccount();
const gemini = aiAccount({ id: "g1", kind: "gemini", label: "Gemini", revision: "rg" });
const ollama = aiAccount({ id: "o1", kind: "ollama", label: "Ollama", hasSecret: false, baseUrl: "http://localhost:11434", revision: "ro" });

/** The editor as the settings page uses it: what it reports comes back as its steps. */
function Editor({
  accounts,
  initial,
  tier = "interactive",
  onChange,
}: {
  accounts: AiAccountInfo[];
  initial: AiLineStep[];
  tier?: AiTier;
  onChange?: (steps: AiLineStep[]) => void;
}) {
  const [steps, setSteps] = useState(initial);
  return (
    <AiLineEditor
      tier={tier}
      accounts={accounts}
      steps={steps}
      onChange={(next) => {
        onChange?.(next);
        setSteps(next);
      }}
    />
  );
}

/**
 * Lets the editor finish a step it is working out: before proposing a step
 * without a model it asks the account's provider what models it has.
 */
const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));

function shownSteps(): AiLineStep[] {
  return screen.queryAllByLabelText(/^Account del passo \d+$/).map((account, i) => ({
    accountId: (account as HTMLSelectElement).value,
    model: (screen.getByLabelText(`Modello del passo ${i + 1}`) as HTMLSelectElement | HTMLInputElement).value,
  }));
}

const twoSteps = [
  { accountId: "a1", model: "claude-haiku-5-5" },
  { accountId: "g1", model: "gemini-3.8-flash" },
];

beforeEach(() => {
  vi.clearAllMocks();
  loadModelOptions.mockResolvedValue([]);
});

describe("AiLineEditor", () => {
  it("shows the steps in order, each with its account and model", () => {
    render(<AiLineEditor tier="interactive" accounts={[claude, gemini]} steps={twoSteps} onChange={vi.fn()} />);

    expect(screen.getByLabelText("Account del passo 1")).toHaveValue("a1");
    expect(screen.getByLabelText("Modello del passo 1")).toHaveValue("claude-haiku-5-5");
    expect(screen.getByLabelText("Account del passo 2")).toHaveValue("g1");
    expect(screen.getByLabelText("Modello del passo 2")).toHaveValue("gemini-3.8-flash");
  });

  it("moves a step up and down, and stops at the ends", () => {
    const onChange = vi.fn();
    render(<AiLineEditor tier="interactive" accounts={[claude, gemini]} steps={twoSteps} onChange={onChange} />);

    expect(screen.getByLabelText("Sposta su il passo 1")).toBeDisabled();
    expect(screen.getByLabelText("Sposta giù il passo 2")).toBeDisabled();

    fireEvent.click(screen.getByLabelText("Sposta giù il passo 1"));
    expect(onChange).toHaveBeenLastCalledWith([twoSteps[1], twoSteps[0]]);

    fireEvent.click(screen.getByLabelText("Sposta su il passo 2"));
    expect(onChange).toHaveBeenLastCalledWith([twoSteps[1], twoSteps[0]]);
  });

  it("removes a step", () => {
    const onChange = vi.fn();
    render(<AiLineEditor tier="interactive" accounts={[claude, gemini]} steps={twoSteps} onChange={onChange} />);

    fireEvent.click(screen.getByLabelText("Togli il passo 1"));

    expect(onChange).toHaveBeenCalledWith([twoSteps[1]]);
  });

  it("adds the next sensible step: cheap models on the line for automatic jobs", () => {
    const onChange = vi.fn();
    const { rerender } = render(<AiLineEditor tier="background" accounts={[claude, gemini]} steps={[]} onChange={onChange} />);
    expect(screen.getByText("Nessun account: i lavori automatici sono fermi.")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Aggiungi passo"));
    expect(onChange).toHaveBeenLastCalledWith([{ accountId: "a1", model: "claude-haiku-5-5" }]);

    rerender(
      <AiLineEditor
        tier="background"
        accounts={[claude, gemini]}
        steps={[{ accountId: "a1", model: "claude-haiku-5-5" }]}
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByText("Aggiungi passo"));
    expect(onChange).toHaveBeenLastCalledWith([
      { accountId: "a1", model: "claude-haiku-5-5" },
      { accountId: "g1", model: "gemini-3.5-flash-lite" },
    ]);
  });

  it("switches to the new account's default model when the account of a step changes", () => {
    const onChange = vi.fn();
    render(<AiLineEditor tier="interactive" accounts={[claude, gemini]} steps={[twoSteps[0]!]} onChange={onChange} />);

    fireEvent.change(screen.getByLabelText("Account del passo 1"), { target: { value: "g1" } });

    expect(onChange).toHaveBeenCalledWith([{ accountId: "g1", model: "gemini-3.8-flash" }]);
  });

  it("asks the provider for its models only when the list is opened, and merges them in", async () => {
    loadModelOptions.mockResolvedValue([
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (veloce, economico)" },
      { id: "claude-new-7", label: "claude-new-7" },
    ]);
    const onChange = vi.fn();
    render(<AiLineEditor tier="interactive" accounts={[claude]} steps={[twoSteps[0]!]} onChange={onChange} />);
    expect(loadModelOptions).not.toHaveBeenCalled();

    const select = screen.getByLabelText("Modello del passo 1");
    fireEvent.focus(select);

    await waitFor(() => expect(screen.getByRole("option", { name: "claude-new-7" })).toBeInTheDocument());
    fireEvent.change(select, { target: { value: "claude-new-7" } });
    expect(onChange).toHaveBeenCalledWith([{ accountId: "a1", model: "claude-new-7" }]);
  });

  it("keeps showing a saved model that no list offers any more", () => {
    render(
      <AiLineEditor
        tier="interactive"
        accounts={[claude]}
        steps={[{ accountId: "a1", model: "claude-retired-1" }]}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByLabelText("Modello del passo 1")).toHaveValue("claude-retired-1");
  });

  it("takes the model as free text for local servers, saved when the field is left", () => {
    const onChange = vi.fn();
    render(
      <AiLineEditor
        tier="interactive"
        accounts={[ollama]}
        steps={[{ accountId: "o1", model: "llama3.2" }]}
        onChange={onChange}
      />,
    );
    const input = screen.getByLabelText("Modello del passo 1");
    expect(input.tagName).toBe("INPUT");

    fireEvent.change(input, { target: { value: " qwen3:8b " } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(input);

    expect(onChange).toHaveBeenCalledWith([{ accountId: "o1", model: "qwen3:8b" }]);
  });

  it("warns about a step without a model", () => {
    render(
      <AiLineEditor tier="interactive" accounts={[ollama]} steps={[{ accountId: "o1", model: "" }]} onChange={vi.fn()} />,
    );
    expect(screen.getByText("Scegli un modello: senza, questo passo viene saltato.")).toBeInTheDocument();
  });

  it("asks for an account first when there is none", () => {
    render(<AiLineEditor tier="interactive" accounts={[]} steps={[]} onChange={vi.fn()} />);
    expect(screen.getByText("Aggiungi prima un account.")).toBeInTheDocument();
    expect(screen.queryByText("Aggiungi passo")).toBeNull();
  });

  describe("the same account and model twice", () => {
    // The line keeps only the first of two equal steps: a change that made
    // two of them used to make one vanish at the next reload.
    it("gives a step moved onto an account already on the line a model that account is not using yet", () => {
      const onChange = vi.fn();
      render(<Editor accounts={[claude, gemini]} initial={twoSteps} onChange={onChange} />);

      // Step 2 becomes Claude, whose default model is step 1.
      fireEvent.change(screen.getByLabelText("Account del passo 2"), { target: { value: "a1" } });

      expect(onChange).toHaveBeenLastCalledWith([
        { accountId: "a1", model: "claude-haiku-5-5" },
        { accountId: "a1", model: "claude-sonnet-5-6" },
      ]);
      expect(shownSteps()).toHaveLength(2);
    });

    it("refuses the account, saying why, when all its models are on the line already", () => {
      const onChange = vi.fn();
      const full = ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", ""].map((model) => ({ accountId: "a1", model }));
      render(<Editor accounts={[claude, gemini]} initial={[...full, twoSteps[1]!]} onChange={onChange} />);

      fireEvent.change(screen.getByLabelText("Account del passo 5"), { target: { value: "a1" } });

      expect(onChange).not.toHaveBeenCalled();
      expect(screen.getByRole("status")).toHaveTextContent("«Claude» è già nella linea con tutti i suoi modelli.");
      expect(screen.getByLabelText("Account del passo 5")).toHaveValue("g1");
      expect(shownSteps()).toHaveLength(5);
    });

    it("refuses a model that another step of the same account already has, and keeps the step as it was", () => {
      const onChange = vi.fn();
      const steps = [
        { accountId: "a1", model: "claude-haiku-5-5" },
        { accountId: "a1", model: "claude-sonnet-5-6" },
      ];
      render(<Editor accounts={[claude]} initial={steps} onChange={onChange} />);

      fireEvent.change(screen.getByLabelText("Modello del passo 2"), { target: { value: "claude-haiku-5-5" } });

      expect(onChange).not.toHaveBeenCalled();
      expect(screen.getByRole("status")).toHaveTextContent("Questo modello è già in un altro passo della linea.");
      expect(shownSteps()).toEqual(steps);

      // The note goes with the next change that is accepted.
      fireEvent.change(screen.getByLabelText("Modello del passo 2"), { target: { value: "claude-opus-5-6" } });
      expect(screen.queryByRole("status")).toBeNull();
      expect(onChange).toHaveBeenCalledTimes(1);
    });

    it("refuses a typed model that repeats another step, and puts back what was there", () => {
      const onChange = vi.fn();
      const steps = [
        { accountId: "o1", model: "llama3.2" },
        { accountId: "o1", model: "qwen3:8b" },
      ];
      render(<Editor accounts={[ollama]} initial={steps} onChange={onChange} />);

      const input = screen.getByLabelText("Modello del passo 2");
      fireEvent.change(input, { target: { value: "llama3.2" } });
      fireEvent.blur(input);

      expect(onChange).not.toHaveBeenCalled();
      expect(input).toHaveValue("qwen3:8b");
      expect(screen.getByRole("status")).toHaveTextContent("Questo modello è già in un altro passo della linea.");
    });

    it("never reports a line with two equal steps, whatever is changed", () => {
      const onChange = vi.fn();
      render(<Editor accounts={[claude, gemini]} initial={twoSteps} onChange={onChange} />);

      fireEvent.change(screen.getByLabelText("Account del passo 1"), { target: { value: "g1" } });
      fireEvent.change(screen.getByLabelText("Account del passo 2"), { target: { value: "a1" } });
      fireEvent.change(screen.getByLabelText("Account del passo 1"), { target: { value: "a1" } });
      fireEvent.click(screen.getByText("Aggiungi passo"));
      fireEvent.click(screen.getByText("Aggiungi passo"));

      for (const [steps] of onChange.mock.calls as [AiLineStep[]][]) {
        const keys = steps.map((step) => `${step.accountId}|${step.model}`);
        expect(new Set(keys).size).toBe(keys.length);
      }
      expect(shownSteps()).toHaveLength(4);
    });
  });

  describe("keyboard focus and what a row has loaded", () => {
    it("keeps the same controls on screen when a step's model or account changes", () => {
      render(<Editor accounts={[claude, gemini]} initial={twoSteps} />);
      const account = screen.getByLabelText("Account del passo 1");
      const model = screen.getByLabelText("Modello del passo 1");

      model.focus();
      fireEvent.change(model, { target: { value: "claude-opus-5-6" } });
      expect(screen.getByLabelText("Modello del passo 1")).toBe(model);
      expect(document.activeElement).toBe(model);

      account.focus();
      fireEvent.change(account, { target: { value: "g1" } });
      expect(screen.getByLabelText("Account del passo 1")).toBe(account);
      expect(document.activeElement).toBe(account);
    });

    it("keeps the focus on the field while a local model is typed and saved", () => {
      render(<Editor accounts={[ollama]} initial={[{ accountId: "o1", model: "llama3.2" }]} />);
      const input = screen.getByLabelText("Modello del passo 1");

      input.focus();
      fireEvent.change(input, { target: { value: "qwen3:8b" } });
      fireEvent.blur(input);

      expect(screen.getByLabelText("Modello del passo 1")).toBe(input);
      expect(input).toHaveValue("qwen3:8b");
    });

    it("follows a step that is moved: the focus stays on its arrow, so it can be moved again", () => {
      const steps = [
        { accountId: "a1", model: "claude-haiku-5-5" },
        { accountId: "g1", model: "gemini-3.8-flash" },
        { accountId: "a1", model: "claude-opus-5-6" },
      ];
      render(<Editor accounts={[claude, gemini]} initial={steps} />);
      const movedAccount = screen.getByLabelText("Account del passo 1");

      const down = screen.getByLabelText("Sposta giù il passo 1");
      down.focus();
      fireEvent.click(down);

      // Same row, now second: its own controls moved with it, and the focus too.
      expect(screen.getByLabelText("Account del passo 2")).toBe(movedAccount);
      expect(document.activeElement).toBe(screen.getByLabelText("Sposta giù il passo 2"));

      fireEvent.click(document.activeElement!);

      // At the end of the line "down" is disabled: the focus goes to "up" instead of being lost.
      expect(screen.getByLabelText("Account del passo 3")).toBe(movedAccount);
      expect(screen.getByLabelText("Sposta giù il passo 3")).toBeDisabled();
      expect(document.activeElement).toBe(screen.getByLabelText("Sposta su il passo 3"));
      expect(shownSteps()).toEqual([steps[1], steps[2], steps[0]]);
    });

    it("moves up the same way", () => {
      render(<Editor accounts={[claude, gemini]} initial={twoSteps} />);

      const up = screen.getByLabelText("Sposta su il passo 2");
      up.focus();
      fireEvent.click(up);

      expect(document.activeElement).toBe(screen.getByLabelText("Sposta giù il passo 1"));
      expect(shownSteps()).toEqual([twoSteps[1], twoSteps[0]]);
    });

    it("keeps the provider's model list after a model from it is chosen, without asking again", async () => {
      loadModelOptions.mockResolvedValue([
        { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (veloce, economico)" },
        { id: "claude-new-7", label: "claude-new-7" },
        { id: "claude-new-8", label: "claude-new-8" },
      ]);
      render(<Editor accounts={[claude]} initial={[twoSteps[0]!]} />);
      const select = screen.getByLabelText("Modello del passo 1");

      fireEvent.focus(select);
      await waitFor(() => expect(screen.getByRole("option", { name: "claude-new-7" })).toBeInTheDocument());
      fireEvent.change(select, { target: { value: "claude-new-7" } });

      expect(select).toHaveValue("claude-new-7");
      expect(screen.getByRole("option", { name: "claude-new-8" })).toBeInTheDocument();
      expect(loadModelOptions).toHaveBeenCalledTimes(1);
    });

    it("shows the new account's models, not the old one's, when a step changes account", async () => {
      loadModelOptions.mockImplementation(async (account: { id: string }) =>
        account.id === "a1" ? [{ id: "claude-only-live", label: "claude-only-live" }] : [{ id: "gemini-only-live", label: "gemini-only-live" }],
      );
      render(<Editor accounts={[claude, gemini]} initial={[twoSteps[0]!]} />);

      fireEvent.focus(screen.getByLabelText("Modello del passo 1"));
      await waitFor(() => expect(screen.getByRole("option", { name: "claude-only-live" })).toBeInTheDocument());

      fireEvent.change(screen.getByLabelText("Account del passo 1"), { target: { value: "g1" } });

      await waitFor(() => expect(screen.queryByRole("option", { name: "claude-only-live" })).toBeNull());
      expect(screen.getByLabelText("Modello del passo 1")).toHaveValue("gemini-3.8-flash");
      fireEvent.focus(screen.getByLabelText("Modello del passo 1"));
      await waitFor(() => expect(screen.getByRole("option", { name: "gemini-only-live" })).toBeInTheDocument());
    });

    it("keeps the rows it has when the line is read again unchanged, or with a step gone", () => {
      let next = 0;
      const newId = () => ++next;
      const first = reconcileRows([], twoSteps, newId);
      expect(first.map((row) => row.id)).toEqual([1, 2]);

      expect(reconcileRows(first, twoSteps.map((step) => ({ ...step })), newId)).toBe(first);

      const without = reconcileRows(first, [twoSteps[1]!], newId);
      expect(without).toEqual([{ id: 2, step: twoSteps[1] }]);

      const added = reconcileRows(first, [...twoSteps, { accountId: "a1", model: "claude-opus-5-6" }], newId);
      expect(added.map((row) => row.id)).toEqual([1, 2, 3]);
    });
  });

  // OpenAI's terms ask for the user's express consent before a personal plan works in the background.
  describe("a ChatGPT account on the line for automatic jobs", () => {
    const chatgpt = aiAccount({ id: "c1", kind: "chatgpt", label: "ChatGPT", revision: "rc" });
    const consent = "Userà il tuo piano ChatGPT anche per i lavori automatici.";
    const claudeStep = { accountId: "a1", model: "claude-haiku-5-5" };

    it("is added only after the user says yes", async () => {
      const onChange = vi.fn();
      render(<Editor tier="background" accounts={[chatgpt]} initial={[]} onChange={onChange} />);

      fireEvent.click(screen.getByRole("button", { name: "Aggiungi passo" }));
      await settle();

      expect(screen.getByText(consent)).toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
      expect(shownSteps()).toEqual([]);

      fireEvent.click(screen.getByRole("button", { name: "Va bene" }));

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith([{ accountId: "c1", model: "" }]);
      expect(shownSteps()).toEqual([{ accountId: "c1", model: "" }]);
      // The question is gone; the sentence stays under the step as a reminder.
      expect(screen.queryByRole("button", { name: "Va bene" })).toBeNull();
      expect(screen.getByText(consent)).toBeInTheDocument();
    });

    it("is not added when the user says no", async () => {
      const onChange = vi.fn();
      render(<Editor tier="background" accounts={[chatgpt]} initial={[]} onChange={onChange} />);

      fireEvent.click(screen.getByRole("button", { name: "Aggiungi passo" }));
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Annulla" }));

      expect(onChange).not.toHaveBeenCalled();
      expect(shownSteps()).toEqual([]);
      expect(screen.queryByText(consent)).toBeNull();
    });

    it("takes over a step only after the user says yes", async () => {
      const onChange = vi.fn();
      render(<Editor tier="background" accounts={[claude, chatgpt]} initial={[claudeStep]} onChange={onChange} />);

      fireEvent.change(screen.getByLabelText("Account del passo 1"), { target: { value: "c1" } });
      await settle();

      expect(screen.getByText(consent)).toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
      // Until then the step is what it was.
      expect(shownSteps()).toEqual([claudeStep]);

      fireEvent.click(screen.getByRole("button", { name: "Va bene" }));

      expect(onChange).toHaveBeenCalledWith([{ accountId: "c1", model: "" }]);
      expect(shownSteps()).toEqual([{ accountId: "c1", model: "" }]);
    });

    it("leaves the step alone when the user says no", async () => {
      const onChange = vi.fn();
      render(<Editor tier="background" accounts={[claude, chatgpt]} initial={[claudeStep]} onChange={onChange} />);

      fireEvent.change(screen.getByLabelText("Account del passo 1"), { target: { value: "c1" } });
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Annulla" }));

      expect(onChange).not.toHaveBeenCalled();
      expect(shownSteps()).toEqual([claudeStep]);
      expect(screen.queryByText(consent)).toBeNull();
    });

    it("drops the question when the line is changed some other way", async () => {
      const onChange = vi.fn();
      render(<Editor tier="background" accounts={[claude, chatgpt]} initial={[claudeStep]} onChange={onChange} />);
      fireEvent.change(screen.getByLabelText("Account del passo 1"), { target: { value: "c1" } });
      await settle();

      fireEvent.click(screen.getByLabelText("Togli il passo 1"));

      expect(onChange).toHaveBeenLastCalledWith([]);
      expect(screen.queryByText(consent)).toBeNull();
    });

    it("is proposed after the accounts that work in the background by themselves", async () => {
      const onChange = vi.fn();
      render(<Editor tier="background" accounts={[chatgpt, claude]} initial={[]} onChange={onChange} />);

      fireEvent.click(screen.getByRole("button", { name: "Aggiungi passo" }));
      await settle();

      expect(onChange).toHaveBeenCalledWith([claudeStep]);
      expect(screen.queryByText(consent)).toBeNull();
    });

    it("says under its step that the plan is used for automatic jobs too", async () => {
      render(
        <AiLineEditor
          tier="background"
          accounts={[claude, chatgpt]}
          steps={[claudeStep, { accountId: "c1", model: "gpt-plan" }]}
          onChange={vi.fn()}
        />,
      );

      expect(screen.getAllByText(consent)).toHaveLength(1);
      expect(screen.queryByRole("button", { name: "Va bene" })).toBeNull();
    });

    it("needs no question on the line for what the user asks for", async () => {
      const onChange = vi.fn();
      render(<Editor tier="interactive" accounts={[chatgpt]} initial={[]} onChange={onChange} />);

      fireEvent.click(screen.getByRole("button", { name: "Aggiungi passo" }));
      await settle();

      expect(onChange).toHaveBeenCalledWith([{ accountId: "c1", model: "" }]);
      expect(screen.queryByText(consent)).toBeNull();
    });

    it("is not proposed again after a no, while another account still has a model to add", async () => {
      const onChange = vi.fn();
      render(<Editor tier="background" accounts={[claude, chatgpt]} initial={[claudeStep]} onChange={onChange} />);

      // Every account is on the line but ChatGPT: that is what "add step" proposes first.
      fireEvent.click(screen.getByRole("button", { name: "Aggiungi passo" }));
      await settle();
      expect(screen.getByText(consent)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Annulla" }));
      expect(onChange).not.toHaveBeenCalled();

      // The next time it adds another model of the account that needs no question.
      fireEvent.click(screen.getByRole("button", { name: "Aggiungi passo" }));
      await settle();

      expect(screen.queryByText(consent)).toBeNull();
      expect(onChange).toHaveBeenCalledTimes(1);
      const added = shownSteps();
      expect(added).toHaveLength(2);
      expect(added[1]!.accountId).toBe("a1");
      expect(added[1]!.model).not.toBe(claudeStep.model);
      expect(added[1]!.model).not.toBe("");
    });

    it("is proposed again after a no when nothing else is left to add", async () => {
      const onChange = vi.fn();
      render(<Editor tier="background" accounts={[chatgpt]} initial={[]} onChange={onChange} />);

      fireEvent.click(screen.getByRole("button", { name: "Aggiungi passo" }));
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Annulla" }));
      fireEvent.click(screen.getByRole("button", { name: "Aggiungi passo" }));
      await settle();

      expect(screen.getByText(consent)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Va bene" }));
      expect(onChange).toHaveBeenCalledWith([{ accountId: "c1", model: "" }]);
    });

    it("can still be chosen for a step after a no", async () => {
      const onChange = vi.fn();
      render(<Editor tier="background" accounts={[claude, chatgpt]} initial={[claudeStep]} onChange={onChange} />);
      fireEvent.click(screen.getByRole("button", { name: "Aggiungi passo" }));
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Annulla" }));

      fireEvent.change(screen.getByLabelText("Account del passo 1"), { target: { value: "c1" } });
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Va bene" }));

      expect(onChange).toHaveBeenCalledWith([{ accountId: "c1", model: "" }]);
    });
  });

  describe("a step that uses the ChatGPT plan", () => {
    const chatgpt = aiAccount({ id: "c1", kind: "chatgpt", label: "ChatGPT", revision: "rc" });
    const planStep = { accountId: "c1", model: "gpt-plan" };
    const paused = (code: "AUTH_ERROR" | "QUOTA_EXCEEDED", message?: string) => [
      {
        accountId: "c1",
        label: "ChatGPT",
        kind: "chatgpt" as const,
        model: "gpt-plan",
        problem: null,
        cooldown: { code, until: Date.now() + 60_000, ...(message ? { message } : {}) },
      },
    ];

    it("says next to its model that the plan is used, with the way to manage the usage", () => {
      render(<AiLineEditor tier="interactive" accounts={[claude, chatgpt]} steps={[planStep, twoSteps[0]!]} onChange={vi.fn()} />);

      expect(screen.getAllByText("Usa il piano ChatGPT")).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: "Gestisci utilizzo" })).toHaveLength(1);
    });

    it("keeps the way to manage the usage on the line for automatic jobs, under the sentence about them", () => {
      render(<AiLineEditor tier="background" accounts={[chatgpt]} steps={[planStep]} onChange={vi.fn()} />);

      expect(screen.getByText("Userà il tuo piano ChatGPT anche per i lavori automatici.")).toBeInTheDocument();
      expect(screen.queryByText("Usa il piano ChatGPT")).toBeNull();
      expect(screen.getByRole("button", { name: "Gestisci utilizzo" })).toBeInTheDocument();
    });

    it("gives the real reason of a pause, not a sentence about a key the account does not have", () => {
      const reason = "Il tuo account ChatGPT non può usare il piano da altre app: serve un piano Plus o Pro.";
      render(
        <AiLineEditor
          tier="interactive"
          accounts={[chatgpt]}
          steps={[planStep]}
          onChange={vi.fn()}
          status={paused("AUTH_ERROR", reason)}
        />,
      );

      expect(screen.getByText(`In pausa per poco dopo un errore: ${reason}`)).toBeInTheDocument();
      expect(screen.queryByText(/chiave/)).toBeNull();
      // With the limit reached, or any other pause, the usage page is one click away.
      expect(screen.getByRole("button", { name: "Gestisci utilizzo" })).toBeInTheDocument();
    });

    it("falls back on the sentence of the error's kind when the pause carries none", () => {
      render(
        <AiLineEditor
          tier="interactive"
          accounts={[chatgpt]}
          steps={[planStep]}
          onChange={vi.fn()}
          status={paused("QUOTA_EXCEEDED")}
        />,
      );

      expect(screen.getByText(/^In pausa per poco dopo un errore: .+/)).toBeInTheDocument();
    });
  });
});
