import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { state, refreshWritingStyle } = vi.hoisted(() => ({
  state: {
    accounts: [] as import("@/services/ai/types").AiAccountInfo[],
    lines: { interactive: [], background: [] } as Record<string, { accountId: string; model: string }[]>,
    cap: 400,
    settings: new Map<string, string>(),
    cooldownListeners: new Set<() => void>(),
  },
  refreshWritingStyle: vi.fn(),
}));

vi.mock("@/services/ai/writingStyleService", () => ({ refreshWritingStyle }));
vi.mock("@/services/db/aiAccounts", () => ({
  listAiAccountInfos: vi.fn(async () => state.accounts),
  getAiAccountInfo: vi.fn(),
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
  onAiCooldownsChanged: vi.fn((listener: () => void) => {
    state.cooldownListeners.add(listener);
    return () => state.cooldownListeners.delete(listener);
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
import { getLineStatus, isAiAvailable, setBackgroundDailyCap, type AiLineStepStatus } from "@/services/ai/router";
import { AiError } from "@/services/ai/errors";
import { listAiAccountInfos } from "@/services/db/aiAccounts";
import { useAccountStore } from "@/stores/accountStore";
import { createMockAiAccountInfo as aiAccount } from "@/test/mocks";

const claude = aiAccount();
const gemini = aiAccount({ id: "g1", kind: "gemini", label: "Gemini", revision: "rg" });

const PAUSED = "In pausa per poco dopo un errore: La chiave non è valida o è scaduta.";

function claudeStep(cooldownUntil: number | null): AiLineStepStatus {
  return {
    accountId: "a1",
    label: "Claude",
    kind: "claude",
    model: "claude-haiku-5-5",
    problem: null,
    cooldown: cooldownUntil === null ? null : { code: "AUTH_ERROR", until: cooldownUntil },
  };
}

function withClaudeOnTheLine() {
  state.accounts = [claude];
  state.lines.interactive = [{ accountId: "a1", model: "claude-haiku-5-5" }];
}

beforeEach(() => {
  vi.clearAllMocks();
  state.accounts = [];
  state.lines = { interactive: [], background: [] };
  state.cap = 400;
  state.settings.clear();
  state.cooldownListeners.clear();
  vi.mocked(getLineStatus).mockImplementation(async () => []);
  vi.mocked(isAiAvailable).mockResolvedValue(true);
  useAccountStore.setState({ accounts: [] });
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
    expect(screen.getByText(/Riassunti nell'elenco, Prioritarie, categorie, etichette smart, bozze di risposta già pronte e lo studio del tuo stile di scrittura lavorano da soli/)).toBeInTheDocument();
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
    expect(screen.getByText("Scrivi un numero, da 0 in su.")).toBeInTheDocument();
  });

  it("says that the daily limit is saved, what zero means, and when it could not be saved", async () => {
    state.accounts = [claude];
    render(<AiSettingsTab />);
    const cap = await screen.findByLabelText("Limite al giorno");
    await waitFor(() => expect(cap).toHaveValue(400));

    fireEvent.change(cap, { target: { value: "0" } });
    fireEvent.blur(cap);
    expect(await screen.findByText("Limite salvato.")).toBeInTheDocument();
    expect(screen.getByText("Con 0 l'AI lavora solo quando lo chiedi tu.")).toBeInTheDocument();

    vi.mocked(setBackgroundDailyCap).mockRejectedValueOnce(new Error("db locked"));
    fireEvent.change(cap, { target: { value: "90" } });
    fireEvent.blur(cap);
    expect(await screen.findByText("Non sono riuscito a salvare il limite. Riprova.")).toBeInTheDocument();
    // What is really in force, not what was typed.
    expect(cap).toHaveValue(0);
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

  it("holds the accounts without their keys", async () => {
    state.accounts = [claude];
    render(<AiSettingsTab />);

    await screen.findByText("Claude (Anthropic)");
    expect(listAiAccountInfos).toHaveBeenCalled();
    expect("secret" in state.accounts[0]!).toBe(false);
  });

  describe("the pause warning", () => {
    // The page used to read the pauses once, when it opened.
    it("appears when a request made meanwhile puts an account in pause", async () => {
      withClaudeOnTheLine();
      render(<AiSettingsTab />);
      await screen.findByLabelText("Account del passo 1");
      expect(screen.queryByText(PAUSED)).toBeNull();

      vi.mocked(getLineStatus).mockImplementation(async (tier) =>
        tier === "interactive" ? [claudeStep(Date.now() + 60_000)] : [],
      );
      act(() => state.cooldownListeners.forEach((listener) => listener()));

      expect(await screen.findByText(PAUSED)).toBeInTheDocument();
    });

    it("goes away when the account answers again before the pause is over", async () => {
      withClaudeOnTheLine();
      vi.mocked(getLineStatus).mockImplementation(async (tier) =>
        tier === "interactive" ? [claudeStep(Date.now() + 60_000)] : [],
      );
      render(<AiSettingsTab />);
      expect(await screen.findByText(PAUSED)).toBeInTheDocument();

      vi.mocked(getLineStatus).mockImplementation(async (tier) => (tier === "interactive" ? [claudeStep(null)] : []));
      act(() => state.cooldownListeners.forEach((listener) => listener()));

      await waitFor(() => expect(screen.queryByText(PAUSED)).toBeNull());
    });

    it("goes away by itself when the pause runs out", async () => {
      withClaudeOnTheLine();
      const until = Date.now() + 250;
      // What the router says: paused until the time comes, then not any more.
      vi.mocked(getLineStatus).mockImplementation(async (tier) =>
        tier === "interactive" ? [claudeStep(Date.now() < until ? until : null)] : [],
      );
      render(<AiSettingsTab />);
      expect(await screen.findByText(PAUSED)).toBeInTheDocument();
      const callsWhilePaused = vi.mocked(getLineStatus).mock.calls.length;

      // Nothing is clicked and no event arrives.
      await waitFor(() => expect(screen.queryByText(PAUSED)).toBeNull(), { timeout: 3_000 });
      expect(vi.mocked(getLineStatus).mock.calls.length).toBeGreaterThan(callsWhilePaused);
    });

    it("stops listening when the page is closed", async () => {
      withClaudeOnTheLine();
      const { unmount } = render(<AiSettingsTab />);
      await screen.findByLabelText("Account del passo 1");
      expect(state.cooldownListeners.size).toBe(1);

      unmount();

      expect(state.cooldownListeners.size).toBe(0);
    });
  });

  describe("the writing style row", () => {
    function withActiveMailAccount() {
      useAccountStore.setState({
        accounts: [{ id: "mail-1", email: "me@example.com", displayName: null, avatarUrl: null, isActive: true }],
      });
    }

    it("is not shown without a mail account, or when automatic jobs cannot run", async () => {
      render(<AiSettingsTab />);
      await screen.findByRole("switch", { name: "Funzioni AI" });
      expect(screen.queryByText("Il tuo stile di scrittura")).toBeNull();
    });

    it("is not shown when the feature cannot be used", async () => {
      withActiveMailAccount();
      vi.mocked(isAiAvailable).mockResolvedValue(false);
      render(<AiSettingsTab />);
      await screen.findByRole("switch", { name: "Funzioni AI" });
      expect(screen.queryByText("Il tuo stile di scrittura")).toBeNull();
    });

    it("says it is working, then that it is done", async () => {
      withActiveMailAccount();
      let finish: (value: string | null) => void = () => {};
      refreshWritingStyle.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
      render(<AiSettingsTab />);

      const button = await screen.findByRole("button", { name: "Rianalizza" });
      fireEvent.click(button);

      const working = await screen.findByRole("button", { name: "Analisi in corso..." });
      expect(working).toBeDisabled();
      expect(refreshWritingStyle).toHaveBeenCalledWith("mail-1");

      await act(async () => finish("stile"));

      const done = await screen.findByRole("button", { name: "Fatto" });
      expect(done).toBeEnabled();
    });

    it("says that there are too few sent messages, instead of «Fatto»", async () => {
      withActiveMailAccount();
      refreshWritingStyle.mockResolvedValueOnce(null);
      render(<AiSettingsTab />);

      fireEvent.click(await screen.findByRole("button", { name: "Rianalizza" }));

      expect(await screen.findByText("Servono almeno tre email inviate per ricavarlo.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Fatto" })).toBeNull();
    });

    it("says in Italian why it failed, and can be tried again", async () => {
      withActiveMailAccount();
      refreshWritingStyle.mockRejectedValueOnce(new AiError("QUOTA_EXCEEDED", undefined, "raw provider text sk-123"));
      refreshWritingStyle.mockResolvedValueOnce("stile");
      render(<AiSettingsTab />);

      fireEvent.click(await screen.findByRole("button", { name: "Rianalizza" }));

      const again = await screen.findByRole("button", { name: "Rianalizza" });
      await waitFor(() => expect(document.querySelector("p.text-danger")).not.toBeNull());
      const message = document.querySelector("p.text-danger")!.textContent ?? "";
      expect(message.length).toBeGreaterThan(10);
      expect(message).not.toContain("sk-123");
      expect(message).not.toContain("QUOTA_EXCEEDED");
      expect(again).toBeEnabled();

      fireEvent.click(again);

      expect(await screen.findByRole("button", { name: "Fatto" })).toBeInTheDocument();
      expect(document.querySelector("p.text-danger")).toBeNull();
    });
  });
});
