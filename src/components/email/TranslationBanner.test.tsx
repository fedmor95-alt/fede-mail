import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { TranslationBanner, type TranslationBannerProps } from "./TranslationBanner";
import type { TranslationBannerView } from "@/hooks/useMessageTranslation";

const handlers = {
  onTranslate: vi.fn(),
  onCancel: vi.fn(),
  onRetry: vi.fn(),
  onToggleOriginal: vi.fn(),
  onDismiss: vi.fn(),
  onSetPref: vi.fn(),
};

function show(view: TranslationBannerView, props: Partial<TranslationBannerProps> = {}) {
  return render(<TranslationBanner view={view} pref="ask" otherTargets={["en", "fr", "de"]} {...handlers} {...props} />);
}

const offer: TranslationBannerView = { kind: "offer", sourceLang: "en", targetLang: "it" };
const done: TranslationBannerView = {
  kind: "done",
  sourceLang: "en",
  targetLang: "it",
  targetIsDefault: true,
  showingOriginal: false,
  servedBy: { accountId: "a", label: "Claude", kind: "claude", model: "claude-haiku-5-5" },
  untranslated: 0,
  stopped: null,
  subject: null,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("TranslationBanner", () => {
  describe("offer", () => {
    it("says which language the message seems to be in and offers to translate", () => {
      show(offer);

      expect(screen.getByText("Questo messaggio sembra in inglese.")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Traduci in italiano" }));
      expect(handlers.onTranslate).toHaveBeenCalledWith("it");
    });

    it("closes for this message", () => {
      show(offer);

      fireEvent.click(screen.getByRole("button", { name: "Chiudi" }));
      expect(handlers.onDismiss).toHaveBeenCalledTimes(1);
    });

    it("has a menu to always or never translate the language", () => {
      show(offer);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Traduci sempre dall'inglese" }));
      expect(handlers.onSetPref).toHaveBeenCalledWith("always");
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Non tradurre mai dall'inglese" }));
      expect(handlers.onSetPref).toHaveBeenLastCalledWith("never");
    });

    it("uses the right preposition for the language", () => {
      show({ kind: "offer", sourceLang: "de", targetLang: "it" });
      fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
      expect(screen.getByRole("menuitem", { name: "Traduci sempre dal tedesco" })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: "Non tradurre mai dal tedesco" })).toBeInTheDocument();
    });

    it("lets a choice already made be taken back", () => {
      show(offer, { pref: "always" });

      fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Traduci sempre dall'inglese" }));
      expect(handlers.onSetPref).toHaveBeenCalledWith("ask");
    });

    it("offers a few other languages under «Traduci in…»", () => {
      show(offer);

      fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Traduci in…" }));
      expect(screen.getByRole("menuitem", { name: "Inglese" })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: "Tedesco" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("menuitem", { name: "Francese" }));
      expect(handlers.onTranslate).toHaveBeenCalledWith("fr");
    });
  });

  describe("while translating", () => {
    it("shows how far it is and can be stopped", () => {
      show({ kind: "translating", progress: { done: 1, total: 5 } });

      expect(screen.getByRole("status")).toHaveTextContent("Traduzione in corso… 2 di 5");
      fireEvent.click(screen.getByRole("button", { name: "Annulla" }));
      expect(handlers.onCancel).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("button", { name: "Traduci in italiano" })).not.toBeInTheDocument();
    });

    it("counts no further than the last request and shows no count for a single one", () => {
      const { unmount } = show({ kind: "translating", progress: { done: 5, total: 5 } });
      expect(screen.getByRole("status")).toHaveTextContent("Traduzione in corso… 5 di 5");
      unmount();

      const single = show({ kind: "translating", progress: { done: 0, total: 1 } });
      expect(screen.getByRole("status").textContent).toBe("Traduzione in corso…Annulla");
      single.unmount();

      show({ kind: "translating", progress: null });
      expect(screen.getByRole("status")).toHaveTextContent("Traduzione in corso…");
    });
  });

  describe("after translating", () => {
    it("marks the translation as written by AI and names the model in the tooltip", () => {
      show(done);

      expect(screen.getByText("Tradotto dall'inglese")).toBeInTheDocument();
      expect(screen.getByTitle("Generato dall'AI: può contenere errori")).toBeInTheDocument();
      expect(screen.getByTitle("Tradotto con Claude · Claude Haiku 5.5")).toBeInTheDocument();
    });

    it("switches between original and translation", () => {
      const { unmount } = show(done);
      fireEvent.click(screen.getByRole("button", { name: "Mostra originale" }));
      expect(handlers.onToggleOriginal).toHaveBeenCalledTimes(1);
      unmount();

      show({ ...done, showingOriginal: true });
      expect(screen.queryByRole("button", { name: "Mostra originale" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Mostra traduzione" }));
      expect(handlers.onToggleOriginal).toHaveBeenCalledTimes(2);
    });

    it("does not call the original a translation, nor mark it as written by AI", () => {
      show({ ...done, showingOriginal: true, untranslated: 2 });

      expect(screen.getByText("Testo originale")).toBeInTheDocument();
      expect(screen.queryByText(/Tradotto/)).not.toBeInTheDocument();
      expect(screen.queryByTitle("Generato dall'AI: può contenere errori")).not.toBeInTheDocument();
      expect(screen.queryByText(/Alcune parti/)).not.toBeInTheDocument();
    });

    it("says why a translation was cut short", () => {
      show({ ...done, untranslated: 4, stopped: "Troppe richieste in poco tempo. Riprova tra un minuto." });

      expect(
        screen.getByText(
          "Traduzione interrotta: alcune parti sono rimaste nella lingua originale. Troppe richieste in poco tempo. Riprova tra un minuto.",
        ),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Riprova" }));
      expect(handlers.onRetry).toHaveBeenCalledTimes(1);
    });

    it("shows the translated subject only with the translation", () => {
      const { unmount } = show({ ...done, subject: "Il tuo ordine" });
      expect(screen.getByText("Il tuo ordine")).toBeInTheDocument();
      expect(screen.getByText("Oggetto:")).toBeInTheDocument();
      unmount();

      show({ ...done, subject: "Il tuo ordine", showingOriginal: true });
      expect(screen.queryByText("Il tuo ordine")).not.toBeInTheDocument();
    });

    it("names the target when it is not the usual one, or when the source is unknown", () => {
      const { unmount } = show({ ...done, sourceLang: "de", targetLang: "en", targetIsDefault: false });
      expect(screen.getByText("Tradotto dal tedesco in inglese")).toBeInTheDocument();
      unmount();

      show({ ...done, sourceLang: null, servedBy: null }, { otherTargets: [] });
      expect(screen.getByText("Tradotto in italiano")).toBeInTheDocument();
      // Nothing to choose: no menu button.
      expect(screen.queryByRole("button", { name: "Altre opzioni di traduzione" })).not.toBeInTheDocument();
    });

    it("says when parts stayed in the original language and lets the user try again", () => {
      show({ ...done, untranslated: 4 });

      expect(screen.getByText("Alcune parti sono rimaste nella lingua originale.")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Riprova" }));
      expect(handlers.onRetry).toHaveBeenCalledTimes(1);
    });

    it("keeps the language menu, with the current choice ticked", () => {
      show(done, { pref: "never" });

      fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Non tradurre mai dall'inglese" }));
      expect(handlers.onSetPref).toHaveBeenCalledWith("ask");
    });
  });

  describe("when the language cannot be named", () => {
    it("offers the translation without a name and without «always» or «never»", () => {
      show({ kind: "offer", sourceLang: null, targetLang: "it" });

      expect(screen.getByText("Questo messaggio sembra in un'altra lingua.")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Traduci in italiano" }));
      expect(handlers.onTranslate).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
      expect(screen.queryByRole("menuitem", { name: /Traduci sempre|Non tradurre mai/ })).not.toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: "Traduci in…" })).toBeInTheDocument();
    });
  });

  describe("after «never»", () => {
    it("says what was chosen and lets the user take it back or close the notice", () => {
      show({ kind: "silenced", sourceLang: "es" });

      expect(screen.getByRole("status")).toHaveTextContent("Non ti proporrò più di tradurre dallo spagnolo.");
      fireEvent.click(screen.getByRole("button", { name: "Annulla" }));
      expect(handlers.onSetPref).toHaveBeenCalledWith("ask");
      fireEvent.click(screen.getByRole("button", { name: "Chiudi" }));
      expect(handlers.onDismiss).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("button", { name: "Altre opzioni di traduzione" })).not.toBeInTheDocument();
    });
  });

  describe("on error", () => {
    it("shows one Italian line with «Riprova»", () => {
      show({ kind: "error", message: "Il servizio AI non è raggiungibile. Controlla la connessione." });

      expect(screen.getByRole("alert")).toHaveTextContent("Il servizio AI non è raggiungibile. Controlla la connessione.");
      fireEvent.click(screen.getByRole("button", { name: "Riprova" }));
      expect(handlers.onRetry).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Chiudi" }));
      expect(handlers.onDismiss).toHaveBeenCalledTimes(1);
    });
  });
});
