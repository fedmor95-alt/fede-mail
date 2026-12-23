import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const { loadModelOptions } = vi.hoisted(() => ({ loadModelOptions: vi.fn() }));
vi.mock("./modelOptions", async () => {
  const actual = await vi.importActual<typeof import("./modelOptions")>("./modelOptions");
  return { ...actual, loadModelOptions };
});

import { AiLineEditor } from "./AiLineEditor";
import { createMockAiAccount as aiAccount } from "@/test/mocks";

const claude = aiAccount();
const gemini = aiAccount({ id: "g1", kind: "gemini", label: "Gemini" });
const ollama = aiAccount({ id: "o1", kind: "ollama", label: "Ollama", secret: null, baseUrl: "http://localhost:11434" });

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
});
