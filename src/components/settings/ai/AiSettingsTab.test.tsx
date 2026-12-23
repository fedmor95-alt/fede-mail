import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { state } = vi.hoisted(() => ({
  state: {
    accounts: [] as import("@/services/ai/types").AiAccount[],
    lines: { interactive: [], background: [] } as Record<string, { accountId: string; model: string }[]>,
    cap: 400,
    settings: new Map<string, string>(),
  },
}));

vi.mock("@/services/db/aiAccounts", () => ({
  listAiAccounts: vi.fn(async () => state.accounts),
  createAiAccount: vi.fn(),
  updateAiAccount: vi.fn(),
  deleteAiAccount: vi.fn(),
}));
vi.mock("@/services/ai/line", () => ({
  readLine: vi.fn(async (tier: string) => state.lines[tier] ?? []),
  writeLine: vi.fn(async (tier: string, steps: { accountId: string; model: string }[]) => {
    state.lines[tier] = steps;
  }),
  removeAccountFromLines: vi.fn(),
}));
vi.mock("@/services/ai/router", () => ({
  isAiAvailable: vi.fn().mockResolvedValue(true),
  getLineStatus: vi.fn(async () => []),
  getBackgroundBudget: vi.fn(async () => ({ used: 12, cap: state.cap, remaining: state.cap - 12 })),
  setBackgroundDailyCap: vi.fn(async (cap: number) => {
    state.cap = cap;
  }),
}));
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => state.settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    state.settings.set(key, value);
  }),
}));
vi.mock("./accountCheck", () => ({ checkAiAccount: vi.fn().mockResolvedValue({ ok: true }) }));
vi.mock("./modelOptions", async () => {
  const actual = await vi.importActual<typeof import("./modelOptions")>("./modelOptions");
  return { ...actual, loadModelOptions: vi.fn().mockResolvedValue([]) };
});

import { AiSettingsTab } from "./AiSettingsTab";
import { notifyAiConfigChanged } from "@/services/ai/configEvents";
import { writeLine } from "@/services/ai/line";
import { getLineStatus, setBackgroundDailyCap } from "@/services/ai/router";
import { createMockAiAccount as aiAccount } from "@/test/mocks";

const claude = aiAccount();
const gemini = aiAccount({ id: "g1", kind: "gemini", label: "Gemini" });

beforeEach(() => {
  vi.clearAllMocks();
  state.accounts = [];
  state.lines = { interactive: [], background: [] };
  state.cap = 400;
  state.settings.clear();
});

describe("AiSettingsTab", () => {
  it("with no account: says so, and the lines ask for one first", async () => {
    render(<AiSettingsTab />);

    expect(await screen.findByText("Nessun account AI")).toBeInTheDocument();
    expect(screen.getAllByText("Aggiungi prima un account.")).toHaveLength(2);
    expect(screen.queryByLabelText("Limite al giorno")).toBeNull();
    expect(await screen.findByRole("switch", { name: "Funzioni AI" })).toBeInTheDocument();
  });

  it("shows accounts, the two lines and the switches", async () => {
    state.accounts = [claude, gemini];
    state.lines = {
      interactive: [
        { accountId: "a1", model: "claude-sonnet-5-6" },
        { accountId: "g1", model: "gemini-3.8-flash" },
      ],
      background: [{ accountId: "g1", model: "gemini-3.5-flash-lite" }],
    };
    render(<AiSettingsTab />);

    for (const title of ["Account AI", "Linea di fallback", "Lavori automatici", "Funzioni"]) {
      expect(await screen.findByText(title)).toBeInTheDocument();
    }
    expect(screen.getByText(/Si prova il primo; se non risponde si passa al successivo\./)).toBeInTheDocument();
    expect(screen.getByText(/Riassunti nell'elenco, priorità, categorie ed etichette/)).toBeInTheDocument();
    const models = screen.getAllByLabelText("Modello del passo 1");
    expect(models.map((m) => (m as HTMLSelectElement).value)).toEqual(["claude-sonnet-5-6", "gemini-3.5-flash-lite"]);
  });

  it("saves a line as soon as it changes, each line on its own", async () => {
    state.accounts = [claude, gemini];
    state.lines = {
      interactive: [
        { accountId: "a1", model: "claude-haiku-5-5" },
        { accountId: "g1", model: "gemini-3.8-flash" },
      ],
      background: [],
    };
    render(<AiSettingsTab />);

    fireEvent.click(await screen.findByLabelText("Sposta giù il passo 1"));

    await waitFor(() =>
      expect(writeLine).toHaveBeenCalledWith("interactive", [
        { accountId: "g1", model: "gemini-3.8-flash" },
        { accountId: "a1", model: "claude-haiku-5-5" },
      ]),
    );
    expect(screen.getByLabelText("Account del passo 1")).toHaveValue("g1");

    const addButtons = screen.getAllByText("Aggiungi passo");
    fireEvent.click(addButtons[1]!);
    await waitFor(() =>
      expect(writeLine).toHaveBeenLastCalledWith("background", [{ accountId: "a1", model: "claude-haiku-5-5" }]),
    );
  });

  it("shows and saves the daily limit of automatic jobs", async () => {
    state.accounts = [claude];
    render(<AiSettingsTab />);

    const cap = await screen.findByLabelText("Limite al giorno");
    await waitFor(() => expect(cap).toHaveValue(400));
    expect(screen.getByText(/Oggi: 12\./)).toBeInTheDocument();

    fireEvent.change(cap, { target: { value: "150" } });
    fireEvent.blur(cap);
    await waitFor(() => expect(setBackgroundDailyCap).toHaveBeenCalledWith(150));

    // Something that is not a number is not saved: the field goes back to the saved limit.
    fireEvent.change(cap, { target: { value: "-5" } });
    fireEvent.blur(cap);
    await waitFor(() => expect(cap).toHaveValue(150));
    expect(setBackgroundDailyCap).toHaveBeenCalledTimes(1);
  });

  it("says which step the router is skipping, and why", async () => {
    state.accounts = [claude, gemini];
    state.lines.interactive = [
      { accountId: "a1", model: "claude-haiku-5-5" },
      { accountId: "g1", model: "gemini-3.8-flash" },
    ];
    vi.mocked(getLineStatus).mockImplementation(async (tier) =>
      tier === "interactive"
        ? [
            {
              accountId: "a1",
              label: "Claude",
              kind: "claude",
              model: "claude-haiku-5-5",
              problem: null,
              cooldown: { code: "AUTH_ERROR", until: Date.now() + 60_000 },
            },
            { accountId: "g1", label: "Gemini", kind: "gemini", model: "gemini-3.8-flash", problem: null, cooldown: null },
          ]
        : [],
    );
    render(<AiSettingsTab />);

    expect(
      await screen.findByText("In pausa per poco dopo un errore: La chiave non è valida o è scaduta."),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/In pausa/)).toHaveLength(1);
  });

  it("follows changes made elsewhere", async () => {
    render(<AiSettingsTab />);
    await screen.findByText("Nessun account AI");

    state.accounts = [claude];
    state.lines.interactive = [{ accountId: "a1", model: "claude-haiku-5-5" }];
    act(() => notifyAiConfigChanged());

    expect(await screen.findByText("Claude (Anthropic)")).toBeInTheDocument();
    expect(screen.queryByText("Nessun account AI")).toBeNull();
    expect(await screen.findByLabelText("Account del passo 1")).toHaveValue("a1");
  });
});
