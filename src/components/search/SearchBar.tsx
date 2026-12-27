import { useState, useRef, useCallback, useEffect } from "react";
import {
  addRecentSearch,
  clearRecentSearches,
  getRecentSearches,
  removeRecentSearch,
} from "@/services/search/recentSearches";
import { runUnifiedSearch } from "@/services/search/unifiedSearch";
import {
  interpretQueryWithOutcome,
  loadQueryContext,
  looksLikeNaturalLanguage,
  type QueryInterpretationOutcome,
} from "@/services/search/naturalQuery";
import { parseSearchQuery } from "@/services/search/searchParser";
import { splitFreeText } from "@/services/search/ftsQuery";
import { getSetting, setSetting } from "@/services/db/settings";
import { useAiFeature } from "@/hooks/useAiFeature";
import { useAccountStore } from "@/stores/accountStore";
import { useThreadStore } from "@/stores/threadStore";
import { useSmartFolderStore } from "@/stores/smartFolderStore";
import { InputDialog } from "@/components/ui/InputDialog";
import { AiMark } from "@/components/ui/AiMark";
import { Clock, Search, X, FolderPlus } from "lucide-react";

/** Remembers whether "Cerca a parole tue" is on ("false" is off; on until the user turns it off). */
const NL_SEARCH_TOGGLE_SETTING = "search_nl_enabled";

const NOT_INTERPRETED_NOTE = "Nessuna interpretazione: ho cercato il testo così com'è.";
/** After a failure: why there is no interpretation, and what was done instead. */
const failedNote = (reason?: string) => (reason ? `${reason} Ho cercato il testo così com'è.` : NOT_INTERPRETED_NOTE);
const SHORT_WORDS_NOTE = "Premi Invio per cercare parole così corte.";
const NOTE_MS = 6000;
const PARTIAL_RESULTS_NOTE = "Nessun messaggio contiene tutte le parole: questi ne contengono solo alcune.";

/** A sentence understood by a model: the text typed, and the query it became. */
interface Interpretation {
  sentence: string;
  query: string;
  explanation: string;
}

/**
 * Whether the text only has words too short for the index. They are found by
 * reading all the mail, which takes a while on a large mailbox: not worth it
 * at every key while a longer word is being typed.
 */
function onlyShortWords(text: string): boolean {
  const { freeText, ...operators } = parseSearchQuery(text);
  if (Object.values(operators).some((value) => value !== undefined)) return false;
  const { terms, shortTerms } = splitFreeText(freeText);
  return terms.length === 0 && shortTerms.length > 0;
}

function searchScope() {
  const { accounts, unifiedView, activeAccountId } = useAccountStore.getState();
  return unifiedView ? accounts.filter((a) => a.provider !== "caldav") : accounts.filter((a) => a.id === activeAccountId);
}

export function SearchBar() {
  const searchQuery = useThreadStore((s) => s.searchQuery);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);

  const [showSaveModal, setShowSaveModal] = useState(false);

  // "Cerca a parole tue": everything below is tied to the text it was made
  // for, and counts only while that text is still the one in the box.
  const nlAvailable = useAiFeature("nl_search");
  const [nlOn, setNlOn] = useState(true);
  const [interpreting, setInterpreting] = useState<string | null>(null);
  const [interpretation, setInterpretation] = useState<Interpretation | null>(null);
  const [note, setNote] = useState<{ sentence: string; text: string } | null>(null);
  const interpretRef = useRef<AbortController | null>(null);
  /**
   * Texts that are not to be sent to a model (again): sentences the user
   * asked to search as they are, and queries a model wrote that the user
   * took into the box to edit.
   */
  const exactRef = useRef<Set<string>>(new Set());
  /** Sentences a model already answered with nothing better than their own words. */
  const nothingRef = useRef<Set<string>>(new Set());
  /** The text in the box whose results are only partial matches. */
  const [partialFor, setPartialFor] = useState<string | null>(null);
  /** The text in the box that waits for Enter to be searched. */
  const [shortFor, setShortFor] = useState<string | null>(null);
  /** The text in the box whose notes the user has closed. */
  const [closedFor, setClosedFor] = useState<string | null>(null);

  // The last searches, listed under the empty box while it is in use
  const [recent, setRecent] = useState<string[]>([]);
  const [recentOpen, setRecentOpen] = useState(false);
  /** The one chosen with the arrows; -1 is none. */
  const [recentIndex, setRecentIndex] = useState(-1);
  /** What was last remembered of the text in the box, until the box is emptied. */
  const rememberedRef = useRef<string | null>(null);

  const showRecent = useCallback((change: Promise<string[]>) => {
    change.then(setRecent).catch((err) => console.error("Failed to use the recent searches:", err));
  }, []);

  const openRecent = () => {
    setRecentIndex(-1);
    setRecentOpen(true);
    showRecent(getRecentSearches());
  };

  /** Mail is searched at every key: a text is remembered when the user stops at it. */
  const remember = () => {
    const text = useThreadStore.getState().searchQuery.trim();
    const before = rememberedRef.current;
    if (text.length < 2 || text === before) return;
    rememberedRef.current = text;
    const reworded = before !== null && (text.startsWith(before) || before.startsWith(text));
    showRecent(addRecentSearch(text, reworded ? before : null));
  };

  useEffect(() => {
    if (!searchQuery.trim()) rememberedRef.current = null;
  }, [searchQuery]);

  // Ctrl+F / "/" from the keyboard shortcuts
  useEffect(() => {
    const focus = () => {
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener("velo-focus-search", focus);
    return () => window.removeEventListener("velo-focus-search", focus);
  }, []);

  useEffect(() => {
    let current = true;
    getSetting(NL_SEARCH_TOGGLE_SETTING)
      .then((value) => {
        if (current && value === "false") setNlOn(false);
      })
      .catch(() => {});
    return () => {
      current = false;
      // Leaving the mail pages stops a sentence still being interpreted.
      interpretRef.current?.abort();
      interpretRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);

  const handleSaveAsSmartFolder = useCallback(() => {
    if (useThreadStore.getState().searchQuery.trim().length < 2) return;
    setShowSaveModal(true);
  }, []);

  /** Shows the results of `query` for as long as `inputValue` stays in the box. */
  const startSearch = useCallback((inputValue: string, query: string) => {
    cancelRef.current?.();
    cancelRef.current = null;
    // The box was cleared (by the user, or by the list on a change of folder) in the meantime.
    if (useThreadStore.getState().searchQuery !== inputValue) return;
    setPartialFor(null);
    setShortFor(null);
    setClosedFor(null);
    useThreadStore.getState().setSearchResults(useThreadStore.getState().searchResults ?? [], true);
    cancelRef.current = runUnifiedSearch(query, searchScope(), (results, pending, details) => {
      if (useThreadStore.getState().searchQuery !== inputValue) return;
      useThreadStore.getState().setSearchResults(results, pending);
      setPartialFor(details?.partial ? inputValue : null);
    });
  }, []);

  const forgetInterpretation = useCallback(() => {
    interpretRef.current?.abort();
    interpretRef.current = null;
    setInterpreting(null);
    setInterpretation(null);
    setNote(null);
  }, []);

  /** Stops the search that is waiting to start, and the one that is running. */
  const stopSearch = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = null;
    cancelRef.current?.();
    cancelRef.current = null;
    setPartialFor(null);
    setShortFor(null);
  }, []);

  // The list clears the search by itself when the folder or the account
  // changes: a sentence still being interpreted is then nobody's.
  useEffect(() => {
    if (interpreting !== null && interpreting !== searchQuery) forgetInterpretation();
  }, [interpreting, searchQuery, forgetInterpretation]);

  const handleChange = useCallback(
    (value: string) => {
      const { setSearch } = useThreadStore.getState();
      setSearch(value, useThreadStore.getState().searchThreadIds);
      forgetInterpretation();

      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = null;

      if (value.trim().length < 2) {
        stopSearch();
        setSearch(value, null);
        useThreadStore.getState().setSearchResults(null, false);
        return;
      }

      debounceRef.current = setTimeout(() => {
        debounceRef.current = null;
        if (onlyShortWords(value)) {
          // The results of the text before are not this one's.
          stopSearch();
          useThreadStore.getState().setSearchResults(null, false);
          setClosedFor(null);
          setShortFor(value);
          return;
        }
        startSearch(value, value.trim());
      }, 300);
    },
    [forgetInterpretation, startSearch, stopSearch],
  );

  const handleClear = useCallback(() => {
    stopSearch();
    forgetInterpretation();
    useThreadStore.getState().clearSearch();
    inputRef.current?.focus();
  }, [forgetInterpretation, stopSearch]);

  /**
   * Enter on a sentence: the text is searched at once as it is, and in the
   * meantime a model is asked what it means. When (and if) the answer
   * comes, and the text is still there, the results become those of the
   * interpreted query.
   */
  const interpretSentence = useCallback(
    async (value: string) => {
      const sentence = value.trim();
      if (debounceRef.current) {
        // Typed and confirmed within the wait: search now.
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
        startSearch(value, sentence);
      }

      interpretRef.current?.abort();
      const controller = new AbortController();
      interpretRef.current = controller;
      setInterpretation(null);
      setNote(null);
      setClosedFor(null);
      setInterpreting(value);

      let outcome: QueryInterpretationOutcome;
      try {
        const ctx = await loadQueryContext(searchScope().map((a) => a.id));
        outcome = await interpretQueryWithOutcome(sentence, ctx, { signal: controller.signal });
      } catch {
        outcome = { status: "failed" };
      }

      // Replaced by another sentence, or stopped: this answer is nobody's.
      if (interpretRef.current !== controller) return;
      interpretRef.current = null;
      setInterpreting(null);
      // Asking again would give the same answer: the sentence is remembered. A failure is not.
      if (outcome.status === "nothing") nothingRef.current.add(sentence);
      if (useThreadStore.getState().searchQuery !== value) return;

      if (outcome.status !== "interpreted") {
        setNote({
          sentence: value,
          text: outcome.status === "failed" ? failedNote(outcome.reason) : NOT_INTERPRETED_NOTE,
        });
        return;
      }
      const { query, explanation } = outcome.interpretation;
      setInterpretation({ sentence: value, query, explanation });
      startSearch(value, query);
    },
    [startSearch],
  );

  const pickRecent = (query: string) => {
    setRecentIndex(-1);
    handleChange(query);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = null;
    startSearch(query, query);
    rememberedRef.current = query;
    showRecent(addRecentSearch(query));
    inputRef.current?.focus();
  };

  const recentShown = recentOpen && searchQuery.trim() === "" && recent.length > 0;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (recentShown) {
      const chosen = recent[recentIndex];
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setRecentIndex((i) => Math.max(-1, Math.min(recent.length - 1, i + step)));
        return;
      }
      if (chosen !== undefined && e.key === "Enter") {
        e.preventDefault();
        pickRecent(chosen);
        return;
      }
      if (chosen !== undefined && e.key === "Delete") {
        e.preventDefault();
        setRecentIndex(-1);
        showRecent(removeRecentSearch(chosen));
        return;
      }
    }
    if (e.key === "Escape") {
      stopSearch();
      forgetInterpretation();
      useThreadStore.getState().clearSearch();
      inputRef.current?.blur();
      return;
    }
    if (e.key !== "Enter") return;
    remember();
    const value = useThreadStore.getState().searchQuery;
    const sentence = value.trim();
    if (sentence.length >= 2 && (debounceRef.current || shortFor === value) && onlyShortWords(value)) {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = null;
      startSearch(value, sentence);
      return;
    }
    if (!nlAvailable || !nlOn) return;
    // Operators typed by hand, keywords and addresses are never sent to a model.
    if (!looksLikeNaturalLanguage(sentence) || exactRef.current.has(sentence)) return;
    if (interpreting === value || interpretation?.sentence === value) return;
    if (nothingRef.current.has(sentence)) {
      // Already asked, with nothing to show for it: the same note, and no second request.
      setNote({ sentence: value, text: NOT_INTERPRETED_NOTE });
      return;
    }
    void interpretSentence(value);
  };

  const handleToggle = () => {
    const next = !nlOn;
    setNlOn(next);
    setSetting(NL_SEARCH_TOGGLE_SETTING, next ? "true" : "false").catch(() => {});
    if (!next && interpretRef.current) {
      interpretRef.current.abort();
      interpretRef.current = null;
      setInterpreting(null);
    }
  };

  const shown = interpretation && interpretation.sentence === searchQuery ? interpretation : null;
  const isInterpreting = interpreting !== null && interpreting === searchQuery;
  const shownNote = note && note.sentence === searchQuery ? note.text : null;
  const showPartial = partialFor !== null && partialFor === searchQuery;
  const showShort = shortFor !== null && shortFor === searchQuery;
  const statusOpen =
    closedFor !== searchQuery && (shown !== null || isInterpreting || shownNote !== null || showPartial || showShort);

  const handleEdit = () => {
    if (!shown) return;
    // What a model wrote is not given back to a model, however it reads.
    exactRef.current.add(shown.query.trim());
    handleChange(shown.query);
    inputRef.current?.focus();
  };

  const handleExactText = () => {
    if (!shown) return;
    const value = shown.sentence;
    exactRef.current.add(value.trim());
    forgetInterpretation();
    startSearch(value, value.trim());
  };

  const showToggle = nlAvailable;
  const nlActive = nlAvailable && nlOn;
  /** What a saved smart folder must hold: operators work there, a sentence does not. */
  const queryToSave = shown ? shown.query : searchQuery.trim();

  return (
    <div className="relative">
      <Search
        size={14}
        className="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-tertiary pointer-events-none"
      />
      <input
        ref={inputRef}
        type="text"
        value={searchQuery}
        onChange={(e) => handleChange(e.target.value)}
        onKeyDown={handleKeyDown}
        onFocus={openRecent}
        onClick={() => {
          if (!recentOpen) openRecent();
        }}
        onBlur={() => {
          setRecentOpen(false);
          remember();
        }}
        autoComplete="off"
        role="combobox"
        aria-expanded={recentShown}
        aria-controls="recent-searches"
        aria-activedescendant={recentShown && recentIndex >= 0 ? `recent-search-${recentIndex}` : undefined}
        placeholder={
          nlActive
            ? "Cerca, o scrivi una frase e premi Invio"
            : "Cerca in tutte le caselle (from: to: has:attachment)"
        }
        className={`w-full bg-bg-tertiary text-text-primary text-sm pl-8 ${showToggle ? "pr-20" : "pr-14"} py-1.5 rounded-md border border-border-primary focus:border-accent focus:outline-none placeholder:text-text-tertiary`}
      />
      {(searchQuery || showToggle) && (
        <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
          {showToggle && (
            <button
              type="button"
              onClick={handleToggle}
              aria-pressed={nlOn}
              aria-label="Cerca a parole tue"
              title={
                nlOn
                  ? "Cerca a parole tue: attivo. Scrivi una frase e premi Invio: viene mandata al modello AI per trasformarla in una ricerca."
                  : "Cerca a parole tue: spento"
              }
              className={`w-5 h-5 flex items-center justify-center rounded text-[0.8125rem] leading-none transition-colors ${
                nlOn ? "text-accent bg-accent/10" : "text-text-tertiary hover:text-text-primary"
              } ${isInterpreting ? "animate-pulse" : ""}`}
            >
              <span aria-hidden="true">✦</span>
            </button>
          )}
          {searchQuery.trim().length >= 2 && (
            <button
              onClick={handleSaveAsSmartFolder}
              className="text-text-tertiary hover:text-accent transition-colors"
              title="Salva come cartella smart"
            >
              <FolderPlus size={14} />
            </button>
          )}
          {searchQuery && (
            <button
              onClick={handleClear}
              className="text-text-tertiary hover:text-text-primary transition-colors"
              title="Cancella la ricerca"
              aria-label="Cancella la ricerca"
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}
      {recentShown && (
        // The box keeps the focus: losing it closes the list before the click arrives.
        <div
          onMouseDown={(e) => e.preventDefault()}
          className="absolute left-0 right-0 top-full mt-1 z-40 rounded-md border border-border-primary bg-bg-primary shadow-md py-1 text-sm"
        >
          <div className="flex items-center justify-between px-2.5 py-1 text-xs text-text-tertiary">
            <span id="recent-searches-title">Ricerche recenti</span>
            <button
              type="button"
              tabIndex={-1}
              onClick={() => showRecent(clearRecentSearches())}
              className="hover:text-text-primary transition-colors"
            >
              Cancella tutte
            </button>
          </div>
          <ul id="recent-searches" role="listbox" aria-labelledby="recent-searches-title">
            {recent.map((query, index) => (
              <li
                key={query}
                role="presentation"
                className={`group flex items-center pr-2 ${index === recentIndex ? "bg-bg-hover" : "hover:bg-bg-hover"}`}
              >
                <button
                  type="button"
                  id={`recent-search-${index}`}
                  role="option"
                  aria-selected={index === recentIndex}
                  tabIndex={-1}
                  onClick={() => pickRecent(query)}
                  title={query}
                  className="min-w-0 flex-1 flex items-center gap-2 px-2.5 py-1.5 text-left text-text-primary"
                >
                  <Clock size={13} className="shrink-0 text-text-tertiary" />
                  <span className="truncate">{query}</span>
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={() => showRecent(removeRecentSearch(query))}
                  title="Togli dalle ricerche recenti"
                  aria-label={`Togli «${query}» dalle ricerche recenti`}
                  className="shrink-0 p-1 text-text-tertiary hover:text-text-primary transition-colors"
                >
                  <X size={12} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {statusOpen && (
        <div className="absolute left-0 right-0 top-full mt-1 z-40 flex items-start gap-2 px-2.5 py-1.5 rounded-md border border-border-primary bg-bg-primary shadow-md text-xs text-text-secondary">
          <div role="status" className="min-w-0 flex-1 flex flex-col gap-1">
            {shown ? (
              <div className="flex items-center gap-2">
                <AiMark />
                <span className="shrink-0">Interpretato come:</span>
                <code
                  title={shown.explanation}
                  className="min-w-0 flex-1 truncate font-mono text-text-primary bg-bg-tertiary rounded px-1 py-0.5"
                >
                  {shown.query}
                </code>
                <button
                  type="button"
                  onClick={handleEdit}
                  title="Metti la ricerca nella casella per modificarla"
                  className="shrink-0 font-medium text-accent hover:text-accent-hover transition-colors"
                >
                  Modifica
                </button>
                <button
                  type="button"
                  onClick={handleExactText}
                  title="Torna alla ricerca delle parole che hai scritto"
                  className="shrink-0 font-medium text-accent hover:text-accent-hover transition-colors"
                >
                  Cerca il testo esatto
                </button>
              </div>
            ) : isInterpreting ? (
              <div className="flex items-center gap-2">
                <span aria-hidden="true" className="text-accent animate-pulse">✦</span>
                <span className="text-text-tertiary">Sto interpretando la frase…</span>
              </div>
            ) : shownNote ? (
              <span className="text-text-tertiary">{shownNote}</span>
            ) : null}
            {showPartial && <span className="text-text-tertiary">{PARTIAL_RESULTS_NOTE}</span>}
            {showShort && <span className="text-text-tertiary">{SHORT_WORDS_NOTE}</span>}
          </div>
          {/* It lies over the first message of the list, which must stay within reach. */}
          <button
            type="button"
            onClick={() => setClosedFor(searchQuery)}
            title="Chiudi"
            aria-label="Chiudi"
            className="shrink-0 mt-0.5 text-text-tertiary hover:text-text-primary transition-colors"
          >
            <X size={12} />
          </button>
        </div>
      )}
      <InputDialog
        isOpen={showSaveModal}
        onClose={() => setShowSaveModal(false)}
        onSubmit={(values) => {
          useSmartFolderStore.getState().createFolder(values.name!.trim(), queryToSave, activeAccountId ?? undefined);
        }}
        title="Salva come cartella smart"
        fields={[
          { key: "name", label: "Nome", defaultValue: searchQuery.trim() },
        ]}
        submitLabel="Salva"
      />
    </div>
  );
}
