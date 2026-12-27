import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/services/search/unifiedSearch", () => ({ runUnifiedSearch: vi.fn() }));
vi.mock("@/services/search/naturalQuery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/search/naturalQuery")>();
  // The real test of what is a sentence; only the model and the database are faked.
  return { ...actual, interpretQueryWithOutcome: vi.fn(), loadQueryContext: vi.fn() };
});
vi.mock("@/services/ai/router", () => ({ runAiJson: vi.fn() }));
vi.mock("@/services/ai/features", () => ({
  isAiFeatureUsable: vi.fn(),
  onAiFeaturesChanged: () => () => {},
}));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(), setSetting: vi.fn(), deleteSetting: vi.fn() }));
vi.mock("@/services/db/accounts", () => ({ getAllAccounts: vi.fn() }));
vi.mock("@/services/db/labels", () => ({ getLabelsForAccount: vi.fn() }));
vi.mock("@/services/db/smartFolders", () => ({
  getSmartFolders: vi.fn(),
  insertSmartFolder: vi.fn(),
  updateSmartFolder: vi.fn(),
  deleteSmartFolder: vi.fn(),
}));

import { SearchBar } from "./SearchBar";
import { runUnifiedSearch } from "@/services/search/unifiedSearch";
import {
  interpretQueryWithOutcome,
  loadQueryContext,
  type QueryInterpretation,
  type QueryInterpretationOutcome,
} from "@/services/search/naturalQuery";
import { isAiFeatureUsable } from "@/services/ai/features";
import { getSetting, setSetting } from "@/services/db/settings";
import { insertSmartFolder } from "@/services/db/smartFolders";
import { useAccountStore, type Account } from "@/stores/accountStore";
import { useThreadStore, type Thread } from "@/stores/threadStore";

const SENTENCE = "le fatture di Rossi di marzo";
const INTERPRETED: QueryInterpretation = {
  query: "from:rossi after:2026/03/01 before:2026/04/01",
  explanation: "Messaggi di Rossi di marzo 2026.",
};
const CTX = { now: new Date(2026, 11, 23), labels: ["Lavoro"], accountEmails: ["a1@example.it"] };
const ACCOUNTS: Account[] = [
  { id: "a1", email: "a1@example.it", displayName: null, avatarUrl: null, isActive: true, provider: "gmail_api" },
  { id: "a2", email: "a2@example.it", displayName: null, avatarUrl: null, isActive: true, provider: "imap" },
  { id: "cal", email: "cal@example.it", displayName: null, avatarUrl: null, isActive: true, provider: "caldav" },
];

type OnUpdate = (threads: Thread[], pending: boolean, details?: { partial: boolean }) => void;
/** What the service says for an interpretation, or for a model that had nothing better than the words typed. */
const outcomeOf = (value: QueryInterpretation | null): QueryInterpretationOutcome =>
  value ? { status: "interpreted", interpretation: value } : { status: "nothing" };
const FAILED: QueryInterpretationOutcome = { status: "failed" };
const PARTIAL_NOTE = "Nessun messaggio contiene tutte le parole: questi ne contengono solo alcune.";
const NOT_INTERPRETED = "Nessuna interpretazione: ho cercato il testo così com'è.";
interface Run {
  query: string;
  accountIds: string[];
  onUpdate: OnUpdate;
  cancel: ReturnType<typeof vi.fn>;
}
let runs: Run[] = [];
const queries = () => runs.map((r) => r.query);
const thread = (id: string) => ({ id, accountId: "a1", subject: id }) as unknown as Thread;

/** An interpretation that arrives when the test says so. */
function interpretationOnDemand() {
  let answer: (value: QueryInterpretationOutcome) => void = () => {};
  let fail: (reason: unknown) => void = () => {};
  vi.mocked(interpretQueryWithOutcome).mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        answer = resolve;
        fail = reject;
      }),
  );
  return {
    answer: (value: QueryInterpretation | null) => act(async () => answer(outcomeOf(value))),
    outcome: (value: QueryInterpretationOutcome) => act(async () => answer(value)),
    fail: (reason: unknown) => act(async () => fail(reason)),
  };
}

const input = () => screen.getByRole("combobox") as HTMLInputElement;
const toggle = () => screen.queryByRole("button", { name: "Cerca a parole tue" });
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });
const pressEnter = async () => {
  await act(async () => {
    fireEvent.keyDown(input(), { key: "Enter" });
  });
};
const wait = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

/** Renders the bar and waits until it knows whether the feature can be offered. */
async function renderBar() {
  const view = render(<SearchBar />);
  await act(async () => {});
  return view;
}

beforeEach(() => {
  vi.clearAllMocks();
  // Fake clock that still moves with the real one: a search left waiting by a
  // test that has ended is dropped with its clock instead of firing in the next.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  runs = [];
  vi.mocked(runUnifiedSearch).mockImplementation((query, accounts, onUpdate) => {
    const cancel = vi.fn();
    runs.push({
      query,
      accountIds: accounts.map((a) => a.id),
      onUpdate: (threads, pending, details = { partial: false }) => onUpdate(threads, pending, details),
      cancel,
    });
    return cancel;
  });
  vi.mocked(isAiFeatureUsable).mockResolvedValue(true);
  vi.mocked(getSetting).mockResolvedValue(null);
  vi.mocked(setSetting).mockResolvedValue(undefined);
  vi.mocked(loadQueryContext).mockResolvedValue(CTX);
  vi.mocked(interpretQueryWithOutcome).mockResolvedValue(outcomeOf(INTERPRETED));
  vi.mocked(insertSmartFolder).mockResolvedValue("sf1");
  useAccountStore.setState({ accounts: ACCOUNTS, activeAccountId: "a1", unifiedView: true });
  useThreadStore.getState().clearSearch();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SearchBar", () => {
  describe("plain search", () => {
    it("searches what is typed after a short wait, in every mail account", async () => {
      await renderBar();
      type("fattura");

      expect(runs).toHaveLength(0);
      await waitFor(() => expect(queries()).toEqual(["fattura"]));
      expect(runs[0]?.accountIds).toEqual(["a1", "a2"]);
      expect(interpretQueryWithOutcome).not.toHaveBeenCalled();

      act(() => runs[0]!.onUpdate([thread("t1")], false));
      expect(useThreadStore.getState().searchResults?.map((t) => t.id)).toEqual(["t1"]);
    });

    it("searches the active account only outside the unified view", async () => {
      useAccountStore.setState({ unifiedView: false, activeAccountId: "a2" });
      await renderBar();
      type("fattura");

      await waitFor(() => expect(runs).toHaveLength(1));
      expect(runs[0]?.accountIds).toEqual(["a2"]);
    });

    it("clears the search with Escape and with the X", async () => {
      await renderBar();
      type("fattura");
      await waitFor(() => expect(runs).toHaveLength(1));
      act(() => runs[0]!.onUpdate([thread("t1")], false));

      fireEvent.keyDown(input(), { key: "Escape" });

      expect(useThreadStore.getState().searchQuery).toBe("");
      expect(useThreadStore.getState().searchResults).toBeNull();
      // The search that was running is stopped.
      expect(runs[0]?.cancel).toHaveBeenCalled();

      type("fattura");
      await waitFor(() => expect(runs).toHaveLength(2));
      fireEvent.click(screen.getByRole("button", { name: "Cancella la ricerca" }));

      expect(useThreadStore.getState().searchQuery).toBe("");
      expect(useThreadStore.getState().searchResults).toBeNull();
      expect(runs[1]?.cancel).toHaveBeenCalled();
    });

    it.each([
      ["Escape", () => fireEvent.keyDown(input(), { key: "Escape" })],
      ["the X", () => fireEvent.click(screen.getByRole("button", { name: "Cancella la ricerca" }))],
      // What the mail list does when the folder or the account changes.
      ["a change of folder", () => act(() => useThreadStore.getState().clearSearch())],
    ])("starts no search when %s comes before the short wait is over", async (_name, clear) => {
      await renderBar();
      type("fattura");

      clear();
      await wait(400);

      // No search for a text that is no longer there, and the folder's own list is back.
      expect(runs).toHaveLength(0);
      expect(useThreadStore.getState()).toMatchObject({ searchQuery: "", searchResults: null, searchPending: false });
    });

    it("waits for Enter before searching words too short for the index, and says so", async () => {
      vi.mocked(isAiFeatureUsable).mockResolvedValue(false);
      await renderBar();
      type("ab");
      await wait(400);

      expect(runs).toHaveLength(0);
      expect(screen.getByRole("status")).toHaveTextContent("Premi Invio per cercare parole così corte.");

      await pressEnter();
      expect(queries()).toEqual(["ab"]);
      expect(screen.queryByRole("status")).toBeNull();

      // Once searched, Enter does not start it over.
      await pressEnter();
      expect(runs).toHaveLength(1);
    });

    it("does not leave the results of the text before under words that wait for Enter", async () => {
      await renderBar();
      type("abc");
      await wait(400);
      act(() => runs[0]!.onUpdate([thread("t1")], false));

      type("ab");
      await wait(400);

      expect(runs[0]?.cancel).toHaveBeenCalled();
      expect(useThreadStore.getState()).toMatchObject({ searchResults: null, searchPending: false });
    });

    it.each(["ab from:rossi", "ab fattura", "is:unread"])("searches «%s» while typing", async (text) => {
      await renderBar();
      type(text);
      await wait(400);
      expect(queries()).toEqual([text]);
    });

    it("starts no search for a text cut down to one character within the wait", async () => {
      await renderBar();
      type("fattura");
      type("f");
      await wait(400);

      expect(runs).toHaveLength(0);
      expect(useThreadStore.getState()).toMatchObject({ searchQuery: "f", searchResults: null, searchPending: false });
    });
  });

  describe("results that are only partial matches", () => {
    it("says so under the bar, for as long as they are the ones shown", async () => {
      await renderBar();
      type("contratto affitto garage");
      await waitFor(() => expect(runs).toHaveLength(1));

      act(() => runs[0]!.onUpdate([], true, { partial: false }));
      expect(screen.queryByRole("status")).toBeNull();
      act(() => runs[0]!.onUpdate([thread("t1")], false, { partial: true }));
      expect(screen.getByRole("status")).toHaveTextContent(PARTIAL_NOTE);

      // Another search starts without the note, and gets it back only if its own results are partial.
      type("contratto affitto");
      expect(screen.queryByRole("status")).toBeNull();
      await waitFor(() => expect(runs).toHaveLength(2));
      act(() => runs[1]!.onUpdate([thread("t2")], false, { partial: false }));
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("can be closed, and stays closed until another search", async () => {
      await renderBar();
      type("fattura bolletta");
      await waitFor(() => expect(runs).toHaveLength(1));
      act(() => runs[0]!.onUpdate([thread("t1")], false, { partial: true }));

      fireEvent.click(screen.getByRole("button", { name: "Chiudi" }));
      expect(screen.queryByRole("status")).toBeNull();
      act(() => runs[0]!.onUpdate([thread("t1"), thread("t2")], false, { partial: true }));
      expect(screen.queryByRole("status")).toBeNull();
      expect(useThreadStore.getState().searchResults).toHaveLength(2);

      type("fattura bollette");
      await waitFor(() => expect(runs).toHaveLength(2));
      act(() => runs[1]!.onUpdate([thread("t1")], false, { partial: true }));
      expect(screen.getByRole("status")).toHaveTextContent(PARTIAL_NOTE);
    });

    it("takes the note away when the search is cleared", async () => {
      await renderBar();
      type("contratto affitto garage");
      await waitFor(() => expect(runs).toHaveLength(1));
      act(() => runs[0]!.onUpdate([thread("t1")], false, { partial: true }));
      expect(screen.getByRole("status")).toHaveTextContent(PARTIAL_NOTE);

      fireEvent.keyDown(input(), { key: "Escape" });

      expect(screen.queryByRole("status")).toBeNull();
    });

    it("says it next to the interpretation, when it is the interpreted query that has no full match", async () => {
      await renderBar();
      type(SENTENCE);
      await pressEnter();
      expect(queries()).toEqual([SENTENCE, INTERPRETED.query]);

      act(() => runs[1]!.onUpdate([thread("t1")], false, { partial: true }));

      const strip = screen.getByRole("status");
      expect(strip).toHaveTextContent("Interpretato come:");
      expect(strip).toHaveTextContent(PARTIAL_NOTE);
    });
  });

  describe("the «Cerca a parole tue» toggle", () => {
    it("is shown, switched on, when the feature can be used", async () => {
      await renderBar();

      expect(isAiFeatureUsable).toHaveBeenCalledWith("nl_search");
      expect(toggle()).toHaveAttribute("aria-pressed", "true");
      expect(toggle()?.getAttribute("title")).toContain("viene mandata al modello AI");
      expect(input().placeholder).toBe("Cerca, o scrivi una frase e premi Invio");
    });

    it("is not shown when the feature is off or no account can serve it, and Enter asks no model", async () => {
      vi.mocked(isAiFeatureUsable).mockResolvedValue(false);
      await renderBar();

      expect(toggle()).toBeNull();
      expect(input().placeholder).toBe("Cerca in tutte le caselle (from: to: has:attachment)");

      type(SENTENCE);
      await pressEnter();

      expect(interpretQueryWithOutcome).not.toHaveBeenCalled();
      expect(loadQueryContext).not.toHaveBeenCalled();
    });

    it("remembers being switched off, and then Enter asks no model", async () => {
      await renderBar();

      fireEvent.click(toggle()!);

      expect(toggle()).toHaveAttribute("aria-pressed", "false");
      expect(toggle()).toHaveAttribute("title", "Cerca a parole tue: spento");
      expect(setSetting).toHaveBeenCalledWith("search_nl_enabled", "false");

      type(SENTENCE);
      await pressEnter();
      expect(interpretQueryWithOutcome).not.toHaveBeenCalled();

      fireEvent.click(toggle()!);
      expect(setSetting).toHaveBeenLastCalledWith("search_nl_enabled", "true");
      expect(toggle()).toHaveAttribute("aria-pressed", "true");
    });

    it("starts switched off when it was left so", async () => {
      vi.mocked(getSetting).mockResolvedValue("false");
      await renderBar();

      expect(getSetting).toHaveBeenCalledWith("search_nl_enabled");
      expect(toggle()).toHaveAttribute("aria-pressed", "false");

      type(SENTENCE);
      await pressEnter();
      expect(interpretQueryWithOutcome).not.toHaveBeenCalled();
    });

    it("stops a sentence being interpreted when switched off", async () => {
      const pending = interpretationOnDemand();
      await renderBar();
      type(SENTENCE);
      await pressEnter();
      const signal = vi.mocked(interpretQueryWithOutcome).mock.calls[0]![2]!.signal!;

      fireEvent.click(toggle()!);

      expect(signal.aborted).toBe(true);
      expect(screen.queryByText("Sto interpretando la frase…")).toBeNull();
      await pending.answer(INTERPRETED);
      // The answer of a stopped request changes nothing.
      expect(screen.queryByText("Interpretato come:")).toBeNull();
      expect(queries()).toEqual([SENTENCE]);
    });
  });

  describe("a sentence confirmed with Enter", () => {
    it("is searched at once as it is, while a model is asked what it means", async () => {
      const pending = interpretationOnDemand();
      await renderBar();
      type(SENTENCE);

      await pressEnter();

      // No waiting for the debounce, and none for the model.
      expect(queries()).toEqual([SENTENCE]);
      expect(loadQueryContext).toHaveBeenCalledWith(["a1", "a2"]);
      expect(interpretQueryWithOutcome).toHaveBeenCalledWith(SENTENCE, CTX, { signal: expect.any(AbortSignal) });
      expect(screen.getByRole("status")).toHaveTextContent("Sto interpretando la frase…");

      act(() => runs[0]!.onUpdate([thread("plain")], false));
      expect(useThreadStore.getState().searchResults?.map((t) => t.id)).toEqual(["plain"]);

      await pending.answer(null);
    });

    it("is not searched twice when Enter comes after the wait", async () => {
      const pending = interpretationOnDemand();
      await renderBar();
      type(SENTENCE);
      await waitFor(() => expect(runs).toHaveLength(1));

      await pressEnter();

      expect(queries()).toEqual([SENTENCE]);
      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(1);
      await pending.answer(null);
    });

    it("switches to the interpreted query when it arrives, and says so under the bar", async () => {
      const pending = interpretationOnDemand();
      await renderBar();
      type(SENTENCE);
      await pressEnter();
      act(() => runs[0]!.onUpdate([thread("plain")], false));

      await pending.answer(INTERPRETED);

      expect(queries()).toEqual([SENTENCE, INTERPRETED.query]);
      expect(runs[0]?.cancel).toHaveBeenCalled();
      // The box still holds what the user wrote.
      expect(input().value).toBe(SENTENCE);
      const strip = screen.getByRole("status");
      expect(strip).toHaveTextContent("Interpretato come:");
      expect(screen.getByText(INTERPRETED.query)).toHaveAttribute("title", INTERPRETED.explanation);
      expect(screen.getByTitle("Generato dall'AI: può contenere errori")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Modifica" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Cerca il testo esatto" })).toBeInTheDocument();

      // Until the new results come, the plain ones stay on screen.
      expect(useThreadStore.getState().searchResults?.map((t) => t.id)).toEqual(["plain"]);
      expect(useThreadStore.getState().searchPending).toBe(true);
      act(() => runs[1]!.onUpdate([thread("interpreted")], false));
      expect(useThreadStore.getState().searchResults?.map((t) => t.id)).toEqual(["interpreted"]);
      expect(useThreadStore.getState().searchPending).toBe(false);
    });

    it("does not ask again for a sentence already interpreted or being interpreted", async () => {
      const pending = interpretationOnDemand();
      await renderBar();
      type(SENTENCE);
      await pressEnter();
      await pressEnter();
      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(1);

      await pending.answer(INTERPRETED);
      await pressEnter();

      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(1);
      expect(queries()).toEqual([SENTENCE, INTERPRETED.query]);
    });

    it("«Modifica» puts the operators in the box, where they are searched as typed", async () => {
      await renderBar();
      type(SENTENCE);
      await pressEnter();
      expect(screen.getByText("Interpretato come:")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Modifica" }));

      expect(input().value).toBe(INTERPRETED.query);
      expect(document.activeElement).toBe(input());
      expect(screen.queryByText("Interpretato come:")).toBeNull();
      await waitFor(() => expect(queries()).toEqual([SENTENCE, INTERPRETED.query, INTERPRETED.query]));

      // Operators are the user's own words now: Enter asks no model.
      await pressEnter();
      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(1);
    });

    it("«Cerca il testo esatto» goes back to the plain search and does not interpret that text again", async () => {
      await renderBar();
      type(SENTENCE);
      await pressEnter();
      expect(queries()).toEqual([SENTENCE, INTERPRETED.query]);

      fireEvent.click(screen.getByRole("button", { name: "Cerca il testo esatto" }));

      expect(queries()).toEqual([SENTENCE, INTERPRETED.query, SENTENCE]);
      expect(input().value).toBe(SENTENCE);
      expect(screen.queryByRole("status")).toBeNull();

      await pressEnter();
      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(1);

      // Also after typing something else and coming back to it.
      type("altro");
      type(SENTENCE);
      await pressEnter();
      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(1);

      // Another sentence is interpreted as usual.
      type("le mail della banca di ieri");
      await pressEnter();
      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(2);
    });

    it("after «Modifica», does not send back to a model a query that a model wrote", async () => {
      // An interpretation made of keywords alone reads like a sentence.
      const keywords = { query: "preventivo tetto casa", explanation: "Messaggi sul preventivo del tetto." };
      vi.mocked(interpretQueryWithOutcome).mockResolvedValue(outcomeOf(keywords));
      await renderBar();
      type("trovami le mail sul preventivo del tetto di casa");
      await pressEnter();
      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: "Modifica" }));
      expect(input().value).toBe("preventivo tetto casa");
      await pressEnter();

      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("status")).toBeNull();
      // Searched as it is, like anything typed.
      await waitFor(() => expect(queries().at(-1)).toBe("preventivo tetto casa"));

      // Changed by hand into another sentence, it is the user's again.
      type("preventivo tetto casa di Rossi");
      await pressEnter();
      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(2);
    });

    it("asks only once about a sentence a model could make nothing of", async () => {
      vi.mocked(interpretQueryWithOutcome).mockResolvedValue(outcomeOf(null));
      await renderBar();
      type("contratto affitto milano");

      await pressEnter();
      expect(screen.getByRole("status")).toHaveTextContent(NOT_INTERPRETED);
      await wait(6100);
      expect(screen.queryByRole("status")).toBeNull();
      await pressEnter();
      await pressEnter();

      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(1);
      // The note comes back, so that Enter is not left without an answer.
      expect(screen.getByRole("status")).toHaveTextContent(NOT_INTERPRETED);

      // Also after other searches in between.
      type("altro");
      type("contratto affitto milano");
      await pressEnter();
      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(1);
    });

    it("asks again about a sentence whose request failed", async () => {
      vi.mocked(interpretQueryWithOutcome).mockResolvedValueOnce(FAILED);
      await renderBar();
      type(SENTENCE);

      await pressEnter();
      expect(screen.getByRole("status")).toHaveTextContent(NOT_INTERPRETED);
      await pressEnter();

      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("status")).toHaveTextContent("Interpretato come:");
    });

    it("stops a sentence still being interpreted when the list clears the search by itself", async () => {
      const pending = interpretationOnDemand();
      await renderBar();
      type(SENTENCE);
      await pressEnter();
      const signal = vi.mocked(interpretQueryWithOutcome).mock.calls[0]![2]!.signal!;
      expect(screen.getByRole("status")).toHaveTextContent("Sto interpretando la frase…");

      // What the mail list does when the folder or the account changes.
      act(() => useThreadStore.getState().clearSearch());

      expect(signal.aborted).toBe(true);
      expect(screen.queryByRole("status")).toBeNull();
      await pending.answer(INTERPRETED);
      expect(queries()).toEqual([SENTENCE]);
      expect(useThreadStore.getState().searchResults).toBeNull();
      // A stopped request teaches nothing about the sentence: it can be asked again.
      vi.mocked(interpretQueryWithOutcome).mockResolvedValue(outcomeOf(INTERPRETED));
      type(SENTENCE);
      await pressEnter();
      expect(interpretQueryWithOutcome).toHaveBeenCalledTimes(2);
    });

    it("leaves the plain results and shows a discreet note when nothing can be made of it", async () => {
      vi.mocked(interpretQueryWithOutcome).mockResolvedValue(outcomeOf(null));
      await renderBar();
      type(SENTENCE);

      await pressEnter();

      expect(queries()).toEqual([SENTENCE]);
      expect(runs[0]?.cancel).not.toHaveBeenCalled();
      expect(screen.getByRole("status")).toHaveTextContent("Nessuna interpretazione: ho cercato il testo così com'è.");
      expect(screen.queryByText("Interpretato come:")).toBeNull();
      expect(screen.queryByRole("button", { name: "Modifica" })).toBeNull();
    });

    it("does the same when the request fails", async () => {
      const pending = interpretationOnDemand();
      await renderBar();
      type(SENTENCE);
      await pressEnter();

      await pending.fail(new Error("rete assente"));

      expect(queries()).toEqual([SENTENCE]);
      expect(screen.getByRole("status")).toHaveTextContent("Nessuna interpretazione: ho cercato il testo così com'è.");

      vi.mocked(loadQueryContext).mockRejectedValue(new Error("db busy"));
      type("le mail della banca di ieri");
      await pressEnter();
      expect(screen.getByRole("status")).toHaveTextContent("Nessuna interpretazione");
    });

    it("says what stopped the request, when it is known", async () => {
      vi.mocked(interpretQueryWithOutcome).mockResolvedValue({ status: "failed", reason: "Chiave rifiutata." });
      await renderBar();
      type(SENTENCE);
      await pressEnter();
      expect(screen.getByRole("status")).toHaveTextContent("Chiave rifiutata. Ho cercato il testo così com'è.");
    });

    it("takes the note away by itself after a while", async () => {
      vi.mocked(interpretQueryWithOutcome).mockResolvedValue(outcomeOf(null));
      await renderBar();
      type(SENTENCE);
      await pressEnter();
      expect(screen.getByRole("status")).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5900);
      });
      expect(screen.getByRole("status")).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("ignores an interpretation that arrives after the text has changed", async () => {
      const pending = interpretationOnDemand();
      await renderBar();
      type(SENTENCE);
      await pressEnter();
      const signal = vi.mocked(interpretQueryWithOutcome).mock.calls[0]![2]!.signal!;

      type("fattura rossi");

      expect(signal.aborted).toBe(true);
      expect(screen.queryByRole("status")).toBeNull();
      await pending.answer(INTERPRETED);
      expect(screen.queryByText("Interpretato come:")).toBeNull();
      await waitFor(() => expect(queries()).toEqual([SENTENCE, "fattura rossi"]));
    });

    it("forgets the interpretation when the search is cleared", async () => {
      await renderBar();
      type(SENTENCE);
      await pressEnter();
      expect(screen.getByText("Interpretato come:")).toBeInTheDocument();

      fireEvent.keyDown(input(), { key: "Escape" });

      expect(screen.queryByRole("status")).toBeNull();
      expect(useThreadStore.getState().searchQuery).toBe("");
    });

    it("hides the interpretation when the list clears the search by itself", async () => {
      await renderBar();
      type(SENTENCE);
      await pressEnter();
      expect(screen.getByText("Interpretato come:")).toBeInTheDocument();

      // What the mail list does when the folder changes.
      act(() => useThreadStore.getState().clearSearch());

      expect(screen.queryByRole("status")).toBeNull();
    });

    it("stops the request when the bar goes away", async () => {
      const pending = interpretationOnDemand();
      const view = await renderBar();
      type(SENTENCE);
      await pressEnter();
      const signal = vi.mocked(interpretQueryWithOutcome).mock.calls[0]![2]!.signal!;

      view.unmount();

      expect(signal.aborted).toBe(true);
      await pending.answer(INTERPRETED);
      expect(queries()).toEqual([SENTENCE]);
    });
  });

  describe("what never reaches a model", () => {
    it.each([
      ["operators typed by hand", "from:rossi fatture di marzo"],
      ["operators at the end", "fatture di marzo is:unread"],
      ["Gmail operators the app does not have", "in:inbox fatture di marzo"],
      ["a quoted phrase", `"fattura di marzo"`],
      ["two words", "fattura marzo"],
      ["an e-mail address", "mario.rossi@example.it"],
      ["a number", "+39 333 1234567"],
    ])("%s", async (_name, text) => {
      await renderBar();
      type(text);

      await pressEnter();

      expect(interpretQueryWithOutcome).not.toHaveBeenCalled();
      expect(loadQueryContext).not.toHaveBeenCalled();
      expect(screen.queryByRole("status")).toBeNull();
      // Searched as typed, as always.
      await waitFor(() => expect(queries()).toEqual([text.trim()]));
    });
  });

  describe("saving as a smart folder", () => {
    it("saves the interpreted query, which a smart folder can run, under the sentence as its name", async () => {
      await renderBar();
      type(SENTENCE);
      await pressEnter();

      fireEvent.click(screen.getByTitle("Salva come cartella smart"));
      fireEvent.click(await screen.findByRole("button", { name: "Salva" }));

      await waitFor(() =>
        expect(insertSmartFolder).toHaveBeenCalledWith(
          expect.objectContaining({ name: SENTENCE, query: INTERPRETED.query, accountId: "a1" }),
        ),
      );
    });

    it("saves the text as typed when there is no interpretation", async () => {
      await renderBar();
      type("from:rossi has:attachment");

      fireEvent.click(screen.getByTitle("Salva come cartella smart"));
      fireEvent.click(await screen.findByRole("button", { name: "Salva" }));

      await waitFor(() =>
        expect(insertSmartFolder).toHaveBeenCalledWith(
          expect.objectContaining({ name: "from:rossi has:attachment", query: "from:rossi has:attachment" }),
        ),
      );
    });
  });
});
