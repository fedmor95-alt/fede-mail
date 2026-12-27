import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DbMessage } from "@/services/db/messages";
import type { MessageTranslation, TranslateMessageOptions, TranslationPrefs } from "@/services/ai/translation";

const { usable, usableChecks, featureListeners, prefs, prefListeners, translateMessage, setTranslationPref, getTranslationPrefs } =
  vi.hoisted(() => ({
    usable: { value: true },
    usableChecks: { count: 0 },
    featureListeners: new Set<() => void>(),
    prefs: { value: { target: "it", always: [] as string[], never: [] as string[] } },
    prefListeners: new Set<() => void>(),
    translateMessage: vi.fn(),
    setTranslationPref: vi.fn(),
    getTranslationPrefs: vi.fn(),
  }));

// The switch and the accounts: one answer for the whole window, counted.
vi.mock("@/services/ai/features", async (original) => ({
  ...(await original<typeof import("@/services/ai/features")>()),
  isAiFeatureUsable: vi.fn(async () => {
    usableChecks.count++;
    return usable.value;
  }),
  onAiFeaturesChanged: (listener: () => void) => {
    featureListeners.add(listener);
    return () => featureListeners.delete(listener);
  },
}));

vi.mock("@/services/ai/translationPrefs", () => ({
  getTranslationPrefs,
  setTranslationPref,
  onTranslationPrefsChanged: (listener: () => void) => {
    prefListeners.add(listener);
    return () => prefListeners.delete(listener);
  },
}));

// The real detector and names; the model is replaced.
vi.mock("@/services/ai/translation", async () => {
  const detect = await vi.importActual<typeof import("@/services/ai/languageDetect")>("@/services/ai/languageDetect");
  const names = await vi.importActual<typeof import("@/services/ai/languageNames")>("@/services/ai/languageNames");
  return { ...detect, ...names, translateMessage };
});

vi.mock("@/components/email/EmailRenderer", () => ({
  EmailRenderer: ({ html, text }: { html: string | null; text: string | null }) => (
    <div data-testid="email-renderer" data-html={html ?? ""} data-text={text ?? ""} />
  ),
}));
vi.mock("@/components/email/InlineAttachmentPreview", () => ({ InlineAttachmentPreview: () => null }));
vi.mock("@/components/email/AttachmentList", () => ({
  AttachmentList: () => null,
  getAttachmentsForMessage: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/components/email/AuthBadge", () => ({ AuthBadge: () => null }));
vi.mock("@/components/email/AuthWarningBanner", () => ({ AuthWarningBanner: () => null }));

import { MessageItem } from "@/components/email/MessageItem";
import { AiError } from "@/services/ai/errors";
import { translationStateKey, useTranslationStore } from "@/stores/translationStore";
import { createMockDbMessage } from "@/test/mocks/entities.mock";
import { resetTranslationShared } from "./translationShared";
import { resetMessageTranslationRuns, TRANSLATE_MESSAGE_EVENT, useMessageTranslation } from "./useMessageTranslation";

const ENGLISH =
  "Hi Federico, thanks for getting back to me so quickly. I've attached the updated proposal with the changes we discussed on the call. Let me know if you have any questions.";
const ITALIAN =
  "Buongiorno Federico, le confermo l'appuntamento di giovedì alle 15 presso i nostri uffici. In allegato trova il preventivo aggiornato con le modifiche richieste.";

function makeMessage(overrides: Partial<DbMessage> = {}): DbMessage {
  return createMockDbMessage({
    id: "m1",
    account_id: "a1",
    thread_id: "t1",
    subject: "Updated proposal",
    is_read: 1,
    body_html: `<p>${ENGLISH}</p>`,
    body_text: ENGLISH,
    ...overrides,
  });
}

const translation: MessageTranslation = {
  subject: "Proposta aggiornata",
  bodyHtml: "<p>Ciao Federico, grazie per la risposta.</p>",
  bodyText: "Ciao Federico, grazie per la risposta.",
  servedBy: { accountId: "ai-1", label: "Claude", kind: "claude", model: "claude-haiku-5-5" },
  fromCache: false,
  untranslated: 0,
  stopped: null,
};

/** Tells the window that a switch or an account changed, as the settings do. */
async function featuresChanged(): Promise<void> {
  await act(async () => {
    for (const listener of [...featureListeners]) listener();
  });
}

const storedStatus = (id = "m1") => useTranslationStore.getState().byMessage[translationStateKey("a1", id)]?.status;

function show(message: DbMessage = makeMessage(), props: { isLast?: boolean } = {}) {
  return render(<MessageItem message={message} isLast={props.isLast ?? true} blockImages={false} />);
}

const shownHtml = () => screen.getByTestId("email-renderer").getAttribute("data-html");
const shownText = () => screen.getByTestId("email-renderer").getAttribute("data-text");
const offerButton = () => screen.findByRole("button", { name: "Traduci in italiano" });

beforeEach(() => {
  vi.clearAllMocks();
  usable.value = true;
  usableChecks.count = 0;
  prefs.value = { target: "it", always: [], never: [] };
  resetTranslationShared();
  resetMessageTranslationRuns();
  useTranslationStore.setState({ byMessage: {} });
  getTranslationPrefs.mockImplementation(async (): Promise<TranslationPrefs> => prefs.value);
  translateMessage.mockResolvedValue(translation);
  setTranslationPref.mockImplementation(async (lang: string, mode: string) => {
    const without = (list: string[]) => list.filter((entry) => entry !== lang);
    prefs.value = {
      target: prefs.value.target,
      always: mode === "always" ? [...without(prefs.value.always), lang] : without(prefs.value.always),
      never: mode === "never" ? [...without(prefs.value.never), lang] : without(prefs.value.never),
    };
    for (const listener of [...prefListeners]) listener();
  });
});

describe("translation of a message in the reader", () => {
  it("offers to translate a message written in another language", async () => {
    show();

    expect(await screen.findByText("Questo messaggio sembra in inglese.")).toBeInTheDocument();
    expect(await offerButton()).toBeInTheDocument();
    expect(translateMessage).not.toHaveBeenCalled();
    expect(shownHtml()).toBe(`<p>${ENGLISH}</p>`);
  });

  it("offers nothing for a message in the user's language, a short one, or a collapsed one", async () => {
    const italian = show(makeMessage({ body_html: `<p>${ITALIAN}</p>`, body_text: ITALIAN }));
    await act(async () => {});
    await act(async () => {});
    expect(screen.queryByText(/Questo messaggio sembra/)).not.toBeInTheDocument();
    italian.unmount();

    const short = show(makeMessage({ body_html: "<p>Thanks, see you!</p>", body_text: "Thanks, see you!" }));
    await act(async () => {});
    await act(async () => {});
    expect(screen.queryByText(/Questo messaggio sembra/)).not.toBeInTheDocument();
    short.unmount();

    show(makeMessage(), { isLast: false });
    await act(async () => {});
    await act(async () => {});
    expect(screen.queryByText(/Questo messaggio sembra/)).not.toBeInTheDocument();
  });

  it("offers nothing while the feature is off", async () => {
    usable.value = false;
    show();
    await act(async () => {});
    await act(async () => {});

    expect(screen.queryByText(/Questo messaggio sembra/)).not.toBeInTheDocument();
    expect(translateMessage).not.toHaveBeenCalled();
  });

  it("offers nothing for a language the user never wants translated", async () => {
    prefs.value = { target: "it", always: [], never: ["en"] };
    show();
    await act(async () => {});
    await act(async () => {});

    expect(screen.queryByText(/Questo messaggio sembra/)).not.toBeInTheDocument();
  });

  it("translates on request, shows the translation and leaves the message itself alone", async () => {
    const message = makeMessage();
    const original = { ...message };
    show(message);

    fireEvent.click(await offerButton());

    expect(await screen.findByText("Tradotto dall'inglese")).toBeInTheDocument();
    expect(translateMessage).toHaveBeenCalledTimes(1);
    expect(translateMessage.mock.calls[0]![0]).toEqual({
      accountId: "a1",
      threadId: "t1",
      id: "m1",
      subject: "Updated proposal",
      bodyHtml: `<p>${ENGLISH}</p>`,
      bodyText: ENGLISH,
    });
    expect(translateMessage.mock.calls[0]![1]).toBe("it");
    expect(translateMessage.mock.calls[0]![2]).toMatchObject({ automatic: false, retry: false });
    expect(shownHtml()).toBe(translation.bodyHtml);
    expect(shownText()).toBe(translation.bodyText);
    expect(screen.getByText("Proposta aggiornata")).toBeInTheDocument();
    expect(screen.getByTitle("Generato dall'AI: può contenere errori")).toBeInTheDocument();
    // Reply, forward and print read this object: it still holds the original.
    expect(message).toEqual(original);
  });

  it("switches between original and translation without asking the model again", async () => {
    show();
    fireEvent.click(await offerButton());
    fireEvent.click(await screen.findByRole("button", { name: "Mostra originale" }));

    expect(shownHtml()).toBe(`<p>${ENGLISH}</p>`);
    expect(shownText()).toBe(ENGLISH);
    expect(screen.queryByText("Proposta aggiornata")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Mostra traduzione" }));
    expect(shownHtml()).toBe(translation.bodyHtml);
    expect(translateMessage).toHaveBeenCalledTimes(1);
  });

  it("shows the progress and can be cancelled", async () => {
    let signal: AbortSignal | undefined;
    translateMessage.mockImplementation(
      (_message: unknown, _target: string, opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void }) => {
        signal = opts.signal;
        opts.onProgress?.(1, 5);
        return new Promise(() => {});
      },
    );
    show();
    fireEvent.click(await offerButton());

    expect(await screen.findByText(/Traduzione in corso… 2 di 5/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Annulla" }));
    expect(signal?.aborted).toBe(true);
    expect(await offerButton()).toBeInTheDocument();
    expect(shownHtml()).toBe(`<p>${ENGLISH}</p>`);
  });

  it("lets the request under way finish when the message goes away, then stops", async () => {
    let options: TranslateMessageOptions | undefined;
    let fail: (err: unknown) => void = () => {};
    translateMessage.mockImplementation((_message: unknown, _target: string, opts: TranslateMessageOptions) => {
      options = opts;
      return new Promise((_resolve, reject) => {
        fail = reject;
      });
    });
    const view = show();
    fireEvent.click(await offerButton());
    await waitFor(() => expect(options).toBeDefined());
    expect(options!.shouldContinue!()).toBe(true);

    view.unmount();

    // The request that is out has been paid for: it is not dropped, but no other one follows it.
    expect(options!.signal!.aborted).toBe(false);
    expect(options!.shouldContinue!()).toBe(false);

    // The service saves what it has and says it stopped: no error is left behind.
    await act(async () => {
      fail(new AiError("ABORTED"));
    });
    expect(storedStatus()).toBe("idle");
  });

  it("goes on when the message comes back while its translation is running", async () => {
    let options: TranslateMessageOptions | undefined;
    let finish: (result: MessageTranslation) => void = () => {};
    translateMessage.mockImplementation((_message: unknown, _target: string, opts: TranslateMessageOptions) => {
      options = opts;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const view = show();
    fireEvent.click(await offerButton());
    await waitFor(() => expect(options).toBeDefined());
    view.unmount();

    show();

    expect(await screen.findByText(/Traduzione in corso/)).toBeInTheDocument();
    expect(options!.shouldContinue!()).toBe(true);
    await act(async () => {
      finish(translation);
    });
    expect(await screen.findByText("Tradotto dall'inglese")).toBeInTheDocument();
    expect(translateMessage).toHaveBeenCalledTimes(1);
  });

  it("finishes a translation nobody is watching and shows it when the message is opened again", async () => {
    let finish: (result: MessageTranslation) => void = () => {};
    translateMessage.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const view = show();
    fireEvent.click(await offerButton());
    await waitFor(() => expect(translateMessage).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => {
      finish(translation);
    });

    show();

    expect(await screen.findByText("Tradotto dall'inglese")).toBeInTheDocument();
    expect(translateMessage).toHaveBeenCalledTimes(1);
  });

  it("shows an Italian sentence when the translation fails, and tries again on request", async () => {
    translateMessage.mockRejectedValueOnce(new AiError("NETWORK_ERROR", undefined, "fetch failed: ECONNRESET"));
    show();
    fireEvent.click(await offerButton());

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Il servizio AI non è raggiungibile. Controlla la connessione.");
    expect(alert.textContent).not.toMatch(/ECONNRESET|fetch failed/);
    expect(shownHtml()).toBe(`<p>${ENGLISH}</p>`);

    fireEvent.click(screen.getByRole("button", { name: "Riprova" }));
    expect(await screen.findByText("Tradotto dall'inglese")).toBeInTheDocument();
    expect(translateMessage).toHaveBeenCalledTimes(2);
  });

  it("says why a translation ended early, and on «Riprova» asks only for what is missing", async () => {
    translateMessage.mockResolvedValueOnce({
      ...translation,
      untranslated: 4,
      stopped: "Troppe richieste in poco tempo. Riprova tra un minuto.",
    });
    show();
    fireEvent.click(await offerButton());

    expect(await screen.findByText(/Traduzione interrotta.*Troppe richieste in poco tempo/)).toBeInTheDocument();
    // What was translated is shown.
    expect(shownHtml()).toBe(translation.bodyHtml);
    expect(translateMessage.mock.calls[0]![2]).toMatchObject({ retry: false });

    fireEvent.click(screen.getByRole("button", { name: "Riprova" }));

    await waitFor(() => expect(translateMessage).toHaveBeenCalledTimes(2));
    expect(translateMessage.mock.calls[1]![1]).toBe("it");
    expect(translateMessage.mock.calls[1]![2]).toMatchObject({ retry: true });
    await waitFor(() => expect(screen.queryByText(/Traduzione interrotta/)).not.toBeInTheDocument());
  });

  it("never shows the raw text of an unexpected error", async () => {
    translateMessage.mockRejectedValueOnce(new TypeError("Cannot read properties of undefined (reading 'x')"));
    show();
    fireEvent.click(await offerButton());

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toMatch(/Cannot read|undefined/);
    expect(alert.textContent!.length).toBeGreaterThan("Riprova".length + 10);
  });

  it("hides the offer for this message when it is closed", async () => {
    const view = show();
    await offerButton();
    fireEvent.click(screen.getByRole("button", { name: "Chiudi" }));
    expect(screen.queryByText(/Questo messaggio sembra/)).not.toBeInTheDocument();

    // Still closed when the thread is opened again.
    view.unmount();
    show();
    await act(async () => {});
    await act(async () => {});
    expect(screen.queryByText(/Questo messaggio sembra/)).not.toBeInTheDocument();

    // Another message is not affected.
    show(makeMessage({ id: "m2" }));
    expect(await screen.findByText("Questo messaggio sembra in inglese.")).toBeInTheDocument();
  });

  it("translates by itself the languages the user always wants translated", async () => {
    prefs.value = { target: "it", always: ["en"], never: [] };
    show();

    expect(await screen.findByText("Tradotto dall'inglese")).toBeInTheDocument();
    expect(translateMessage).toHaveBeenCalledTimes(1);
    expect(shownHtml()).toBe(translation.bodyHtml);
    // Said to the service, which then does not pay twice for a message it could not translate.
    expect(translateMessage.mock.calls[0]![2]).toMatchObject({ automatic: true, retry: false });
  });

  it("shows the error of a translation started by itself once, without starting it again", async () => {
    prefs.value = { target: "it", always: ["en"], never: [] };
    translateMessage.mockRejectedValue(new AiError("BAD_RESPONSE"));
    show();

    expect(await screen.findByRole("alert")).toHaveTextContent("La risposta del modello non era utilizzabile. Riprova.");
    for (let i = 0; i < 5; i++) await act(async () => {});
    expect(translateMessage).toHaveBeenCalledTimes(1);

    // «Riprova» is the user asking.
    fireEvent.click(screen.getByRole("button", { name: "Riprova" }));
    await waitFor(() => expect(translateMessage).toHaveBeenCalledTimes(2));
    expect(translateMessage.mock.calls[1]![2]).toMatchObject({ automatic: false, retry: true });
  });

  it("waits before sending a message opened in passing", async () => {
    prefs.value = { target: "it", always: ["en"], never: [] };
    show();
    await waitFor(() => expect(translateMessage).toHaveBeenCalled());
    const options = translateMessage.mock.calls[0]![2] as TranslateMessageOptions;

    vi.useFakeTimers();
    try {
      let over = false;
      void options.beforeAsking!().then(() => {
        over = true;
      });
      await vi.advanceTimersByTimeAsync(600);
      expect(over).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(over).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes back to the offer, with no error, when a translation nobody asked for meets the daily limit", async () => {
    prefs.value = { target: "it", always: ["en"], never: [] };
    translateMessage.mockRejectedValueOnce(new AiError("DAILY_LIMIT"));
    show();

    const button = await offerButton();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(translateMessage).toHaveBeenCalledTimes(1);

    fireEvent.click(button);
    expect(await screen.findByText("Tradotto dall'inglese")).toBeInTheDocument();
    expect(translateMessage.mock.calls[1]![2]).toMatchObject({ automatic: false });
    expect(translateMessage.mock.calls[1]![2].beforeAsking).toBeUndefined();
  });

  it("does not start again by itself after the user cancelled", async () => {
    prefs.value = { target: "it", always: ["en"], never: [] };
    translateMessage.mockImplementation(() => new Promise(() => {}));
    show();

    fireEvent.click(await screen.findByRole("button", { name: "Annulla" }));
    await act(async () => {});
    await act(async () => {});

    expect(translateMessage).toHaveBeenCalledTimes(1);
    expect(await offerButton()).toBeInTheDocument();
  });

  it("keeps the translation when the message is shown again", async () => {
    const view = show();
    fireEvent.click(await offerButton());
    await screen.findByText("Tradotto dall'inglese");
    view.unmount();

    show();

    expect(await screen.findByText("Tradotto dall'inglese")).toBeInTheDocument();
    expect(shownHtml()).toBe(translation.bodyHtml);
    expect(translateMessage).toHaveBeenCalledTimes(1);
  });

  it("saves «always» from the menu and then translates", async () => {
    show();
    await offerButton();

    fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Traduci sempre dall'inglese" }));

    await waitFor(() => expect(setTranslationPref).toHaveBeenCalledWith("en", "always"));
    expect(await screen.findByText("Tradotto dall'inglese")).toBeInTheDocument();
  });

  it("saves «never» from the menu and removes the offer, also from a translated message", async () => {
    show();
    fireEvent.click(await offerButton());
    await screen.findByText("Tradotto dall'inglese");

    fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Non tradurre mai dall'inglese" }));

    await waitFor(() => expect(setTranslationPref).toHaveBeenCalledWith("en", "never"));
    await waitFor(() => expect(screen.queryByText(/Tradotto|Questo messaggio sembra/)).not.toBeInTheDocument());
    expect(shownHtml()).toBe(`<p>${ENGLISH}</p>`);
  });

  it("says once that the language will not be offered again, with a way back that costs nothing", async () => {
    const view = show();
    await offerButton();
    fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Non tradurre mai dall'inglese" }));

    expect(await screen.findByText("Non ti proporrò più di tradurre dall'inglese.")).toBeInTheDocument();
    expect(screen.queryByText(/Questo messaggio sembra/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Annulla" }));

    await waitFor(() => expect(setTranslationPref).toHaveBeenLastCalledWith("en", "ask"));
    expect(await screen.findByText("Questo messaggio sembra in inglese.")).toBeInTheDocument();
    expect(translateMessage).not.toHaveBeenCalled();

    // Chosen again and left alone: the notice is not there the next time the message is opened.
    fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Non tradurre mai dall'inglese" }));
    await screen.findByText("Non ti proporrò più di tradurre dall'inglese.");
    view.unmount();
    show();
    await act(async () => {});
    await act(async () => {});
    expect(screen.queryByText(/Non ti proporrò|Questo messaggio sembra/)).not.toBeInTheDocument();
  });

  it("translates into another language for this message only", async () => {
    show();
    await offerButton();

    fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Traduci in…" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Francese" }));

    expect(await screen.findByText("Tradotto dall'inglese in francese")).toBeInTheDocument();
    expect(translateMessage.mock.calls[0]![1]).toBe("fr");
    expect(setTranslationPref).not.toHaveBeenCalled();
  });

  it("translates when asked from the message menu, opening a collapsed message", async () => {
    prefs.value = { target: "it", always: [], never: ["en"] };
    show(makeMessage(), { isLast: false });
    await act(async () => {});
    expect(screen.queryByTestId("email-renderer")).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new CustomEvent(TRANSLATE_MESSAGE_EVENT, { detail: { messageId: "other", accountId: "a1" } }));
    });
    expect(translateMessage).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new CustomEvent(TRANSLATE_MESSAGE_EVENT, { detail: { messageId: "m1", accountId: "a1" } }));
    });

    expect(await screen.findByText("Tradotto dall'inglese")).toBeInTheDocument();
    expect(shownHtml()).toBe(translation.bodyHtml);
    expect(translateMessage).toHaveBeenCalledTimes(1);
  });
});

describe("what the message is judged on", () => {
  const NORWEGIAN =
    "Hei Federico, takk for meldingen din. Jeg sender deg det oppdaterte tilbudet med endringene vi snakket om i går. Ta gjerne kontakt hvis du har noen spørsmål.";
  const NOTICE =
    "The information contained in this message is confidential and may be legally privileged. If you are not the intended recipient, please notify the sender immediately and delete this message from your system. Any unauthorized use, disclosure or copying is strictly prohibited.";

  it("goes by the HTML body, the one that is shown and translated", async () => {
    // The text part of a newsletter only says how to read it, in Italian.
    const stub = "Per visualizzare correttamente questo messaggio apri la versione web con il tuo programma di posta, oppure copia il collegamento nel browser.";
    const first = show(makeMessage({ body_text: stub }));
    expect(await screen.findByText("Questo messaggio sembra in inglese.")).toBeInTheDocument();
    first.unmount();

    // An Italian message whose text part is an English stub: nothing to offer.
    const english = "To view this email as a web page, open the online version with your browser. This message was sent in HTML format and your mail program does not display it.";
    show(makeMessage({ id: "m2", body_html: `<p>${ITALIAN}</p>`, body_text: english }));
    await act(async () => {});
    await act(async () => {});
    await act(async () => {});
    expect(screen.queryByText(/Questo messaggio sembra/)).not.toBeInTheDocument();
  });

  it("offers nothing for a short Italian message with an English legal notice under it", async () => {
    show(makeMessage({ body_html: `<p>${ITALIAN.slice(0, 92)}</p><p>Mario Rossi</p><p>${NOTICE}</p>`, body_text: null }));
    await act(async () => {});
    await act(async () => {});
    await act(async () => {});

    expect(screen.queryByText(/Questo messaggio sembra/)).not.toBeInTheDocument();
  });

  it("offers a translation without naming a language it cannot tell from its neighbours", async () => {
    prefs.value = { target: "it", always: ["da", "no"], never: [] };
    show(makeMessage({ body_html: `<p>${NORWEGIAN}</p>`, body_text: NORWEGIAN }));

    expect(await screen.findByText("Questo messaggio sembra in un'altra lingua.")).toBeInTheDocument();
    // Not started by itself, and nothing to remember for a language without a name.
    expect(translateMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Altre opzioni di traduzione" }));
    expect(screen.queryByRole("menuitem", { name: /Traduci sempre|Non tradurre mai/ })).not.toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.click(await offerButton());
    expect(await screen.findByText("Tradotto in italiano")).toBeInTheDocument();
    expect(translateMessage.mock.calls[0]![1]).toBe("it");
  });
});

describe("when translation is switched off", () => {
  it("stops the translation that is running and takes the banner away", async () => {
    let signal: AbortSignal | undefined;
    translateMessage.mockImplementation((_message: unknown, _target: string, opts: TranslateMessageOptions) => {
      signal = opts.signal;
      return new Promise(() => {});
    });
    show();
    fireEvent.click(await offerButton());
    await screen.findByText(/Traduzione in corso/);

    usable.value = false;
    await featuresChanged();

    await waitFor(() => expect(signal?.aborted).toBe(true));
    expect(storedStatus()).toBe("idle");
    expect(screen.queryByText(/Traduzione in corso|Questo messaggio sembra/)).not.toBeInTheDocument();
    expect(shownHtml()).toBe(`<p>${ENGLISH}</p>`);
  });

  it("hides a translation already on screen, and brings it back with the switch", async () => {
    show();
    fireEvent.click(await offerButton());
    await screen.findByText("Tradotto dall'inglese");

    usable.value = false;
    await featuresChanged();
    await waitFor(() => expect(screen.queryByText(/Tradotto/)).not.toBeInTheDocument());
    expect(shownHtml()).toBe(`<p>${ENGLISH}</p>`);

    usable.value = true;
    await featuresChanged();
    expect(await screen.findByText("Tradotto dall'inglese")).toBeInTheDocument();
    expect(translateMessage).toHaveBeenCalledTimes(1);
  });

  it("notices a switch turned off in another window: when the service says so, and when the window is used again", async () => {
    // The settings are in the main window: a thread in its own window gets no notice.
    translateMessage.mockImplementation(async () => {
      usable.value = false;
      throw new AiError("NOT_CONFIGURED", "La funzione «Traduzione dei messaggi» è spenta nelle impostazioni.");
    });
    const view = show();
    fireEvent.click(await offerButton());

    await waitFor(() => expect(screen.queryByText(/Questo messaggio sembra|Traduzione in corso/)).not.toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(storedStatus()).toBe("idle");
    view.unmount();

    usable.value = true;
    await featuresChanged();
    show(makeMessage({ id: "m2" }));
    await offerButton();
    usable.value = false;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(screen.queryByText(/Questo messaggio sembra/)).not.toBeInTheDocument());
  });

  it("shows the reason when the service cannot work although the switch is on", async () => {
    translateMessage.mockRejectedValueOnce(new AiError("NOT_CONFIGURED"));
    show();
    fireEvent.click(await offerButton());

    expect(await screen.findByRole("alert")).toHaveTextContent("Nessun account AI è pronto. Aggiungine uno nelle impostazioni.");
  });
});

describe("many messages at once", () => {
  function Probe({ message }: { message: DbMessage }) {
    const translation = useMessageTranslation(message, true);
    return <div data-testid={`probe-${message.id}`}>{translation.view?.kind ?? "none"}</div>;
  }
  const messages = (count: number) => Array.from({ length: count }, (_, n) => makeMessage({ id: `m${n}` }));

  it("checks the switch and reads the preferences once for the whole thread", async () => {
    render(
      <>
        {messages(40).map((message) => (
          <Probe key={message.id} message={message} />
        ))}
      </>,
    );

    await waitFor(() => expect(screen.getByTestId("probe-m39")).toHaveTextContent("offer"));
    expect(screen.getByTestId("probe-m0")).toHaveTextContent("offer");
    expect(usableChecks.count).toBe(1);
    expect(getTranslationPrefs).toHaveBeenCalledTimes(1);
  });

  it("translates each message of a long thread once, however many are open", async () => {
    prefs.value = { target: "it", always: ["en"], never: [] };
    const list = messages(70);
    render(
      <>
        {list.map((message) => (
          <Probe key={message.id} message={message} />
        ))}
      </>,
    );

    await waitFor(() => {
      for (const message of list) expect(screen.getByTestId(`probe-${message.id}`)).toHaveTextContent("done");
    });
    // Nothing starts over: the state of a message on screen is never dropped to make room.
    for (let i = 0; i < 5; i++) await act(async () => {});
    expect(translateMessage).toHaveBeenCalledTimes(70);
    expect(Object.keys(useTranslationStore.getState().byMessage)).toHaveLength(70);
    for (const message of list) expect(screen.getByTestId(`probe-${message.id}`)).toHaveTextContent("done");
  });
});

