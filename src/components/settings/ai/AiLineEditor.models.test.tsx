import { useState } from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

// The real model lists (asked of the provider, kept in memory), with only the provider replaced.
const { getProviderClient, saved } = vi.hoisted(() => ({
  getProviderClient: vi.fn(),
  saved: new Map<string, unknown>(),
}));
vi.mock("@/services/ai/providerManager", () => ({ getProviderClient }));
vi.mock("@/services/db/aiAccounts", () => ({ getAiAccount: vi.fn(async (id: string) => saved.get(id) ?? null) }));

import { AiLineEditor } from "./AiLineEditor";
import { clearModelOptionsCache } from "./modelOptions";
import { createMockAiAccount, createMockAiAccountInfo } from "@/test/mocks";
import type { AiLineStep } from "@/services/ai/line";
import type { AiAccountInfo } from "@/services/ai/types";

const EMPTY_MODEL_HINT = "Scegli un modello: senza, questo passo viene saltato.";

function localServer(): AiAccountInfo {
  const account = createMockAiAccount({
    id: "l1",
    kind: "openai_compatible",
    label: "Server locale",
    secret: null,
    baseUrl: "http://localhost:8123/v1",
  });
  saved.set(account.id, account);
  return createMockAiAccountInfo({
    id: account.id,
    kind: account.kind,
    label: account.label,
    baseUrl: account.baseUrl,
    hasSecret: false,
    revision: "rl",
  });
}

function serverWith(models: string[] | Error) {
  const listModels = vi.fn(async () => {
    if (models instanceof Error) throw models;
    return models.map((id) => ({ id, label: id }));
  });
  getProviderClient.mockResolvedValue({ generate: vi.fn(), check: vi.fn(), listModels });
  return listModels;
}

function Editor({ accounts, initial }: { accounts: AiAccountInfo[]; initial: AiLineStep[] }) {
  const [steps, setSteps] = useState(initial);
  return <AiLineEditor tier="interactive" accounts={accounts} steps={steps} onChange={setSteps} />;
}

function shownSteps(): AiLineStep[] {
  return screen.queryAllByLabelText(/^Account del passo \d+$/).map((account, i) => ({
    accountId: (account as HTMLSelectElement).value,
    model: (screen.getByLabelText(`Modello del passo ${i + 1}`) as HTMLInputElement).value,
  }));
}

const addStep = () => fireEvent.click(screen.getByRole("button", { name: "Aggiungi passo" }));

beforeEach(() => {
  vi.clearAllMocks();
  clearModelOptionsCache();
  saved.clear();
});

describe("AiLineEditor, a second step of the same local account", () => {
  const firstStep = { accountId: "l1", model: "modello-grande" };

  it("proposes the server's next free model, asking the server for its list", async () => {
    const listModels = serverWith(["modello-grande", "modello-piccolo"]);
    render(<Editor accounts={[localServer()]} initial={[firstStep]} />);

    addStep();

    await waitFor(() => expect(shownSteps()).toEqual([firstStep, { accountId: "l1", model: "modello-piccolo" }]));
    expect(screen.queryByText(EMPTY_MODEL_HINT)).toBeNull();
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it("uses the list already fetched for the model field, without asking again", async () => {
    const listModels = serverWith(["modello-grande", "modello-piccolo"]);
    render(<Editor accounts={[localServer()]} initial={[firstStep]} />);
    fireEvent.focus(screen.getByLabelText("Modello del passo 1"));
    await waitFor(() => expect(listModels).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.querySelector('datalist option[value="modello-piccolo"]')).not.toBeNull());

    addStep();

    // Known already: the step is there at once.
    expect(shownSteps()).toEqual([firstStep, { accountId: "l1", model: "modello-piccolo" }]);
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it("goes on through the list, then has nothing more to add", async () => {
    serverWith(["modello-grande", "modello-piccolo", "modello-medio"]);
    render(<Editor accounts={[localServer()]} initial={[firstStep]} />);

    addStep();
    await waitFor(() => expect(shownSteps()).toHaveLength(2));
    addStep();
    await waitFor(() => expect(shownSteps()).toHaveLength(3));

    expect(shownSteps().map((s) => s.model)).toEqual(["modello-grande", "modello-piccolo", "modello-medio"]);
    expect(screen.getByRole("button", { name: "Aggiungi passo" })).toBeDisabled();
  });

  it("adds one step, not two, when the button is pressed twice while the server answers", async () => {
    serverWith(["modello-grande", "modello-piccolo", "modello-medio"]);
    render(<Editor accounts={[localServer()]} initial={[firstStep]} />);

    addStep();
    // It says what it waits for, and takes no second press.
    const waiting = screen.getByRole("button", { name: "Leggo i modelli..." });
    expect(waiting).toBeDisabled();
    fireEvent.click(waiting);

    await waitFor(() => expect(shownSteps()).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shownSteps()).toHaveLength(2);
  });

  it("keeps the empty model and its hint when the server does not say what it has", async () => {
    serverWith(new Error("offline"));
    render(<Editor accounts={[localServer()]} initial={[firstStep]} />);

    addStep();

    await waitFor(() => expect(shownSteps()).toEqual([firstStep, { accountId: "l1", model: "" }]));
    expect(screen.getByText(EMPTY_MODEL_HINT)).toBeInTheDocument();
  });

  it("adds the step without a model when the server keeps silent, instead of waiting for good", async () => {
    vi.useFakeTimers();
    try {
      getProviderClient.mockResolvedValue({ generate: vi.fn(), check: vi.fn(), listModels: () => new Promise(() => {}) });
      render(<Editor accounts={[localServer()]} initial={[firstStep]} />);
      addStep();
      await act(async () => vi.advanceTimersByTimeAsync(14_000));
      expect(shownSteps()).toEqual([firstStep]);
      await act(async () => vi.advanceTimersByTimeAsync(1_500));

      expect(shownSteps()).toEqual([firstStep, { accountId: "l1", model: "" }]);
      expect(screen.getByText(EMPTY_MODEL_HINT)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Aggiungi passo" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when an Ollama model does not run on this computer", () => {
    const ollama = createMockAiAccountInfo({ id: "o1", kind: "ollama", label: "Ollama", hasSecret: false });
    render(
      <Editor
        accounts={[ollama]}
        initial={[
          { accountId: "o1", model: "gpt-oss:120b-cloud" },
          { accountId: "o1", model: "llama3.2" },
        ]}
      />,
    );
    expect(screen.getAllByText(/gira sui server di Ollama: il testo delle email esce dal computer/)).toHaveLength(1);
  });

  it("gives a step moved onto the local account a model the server has", async () => {
    serverWith(["modello-grande", "modello-piccolo"]);
    const claude = createMockAiAccountInfo();
    render(
      <Editor accounts={[localServer(), claude]} initial={[firstStep, { accountId: "a1", model: "claude-haiku-5-5" }]} />,
    );

    fireEvent.change(screen.getByLabelText("Account del passo 2"), { target: { value: "l1" } });

    await waitFor(() => expect(shownSteps()).toEqual([firstStep, { accountId: "l1", model: "modello-piccolo" }]));
  });
});
