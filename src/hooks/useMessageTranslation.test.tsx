import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DbMessage } from "@/services/db/messages";
import type { MessageTranslation, TranslationPrefs } from "@/services/ai/translation";

const { usable, prefs, prefListeners, translateMessage, setTranslationPref } = vi.hoisted(() => ({
  usable: { value: true },
  prefs: { value: { target: "it", always: [] as string[], never: [] as string[] } },
  prefListeners: new Set<() => void>(),
  translateMessage: vi.fn(),
  setTranslationPref: vi.fn(),
}));

vi.mock("@/hooks/useAiFeature", () => ({
  useAiFeature: () => usable.value,
}));

// The real detector and names; the model and the settings are replaced.
vi.mock("@/services/ai/translation", async () => {
  const detect = await vi.importActual<typeof import("@/services/ai/languageDetect")>("@/services/ai/languageDetect");
  const names = await vi.importActual<typeof import("@/services/ai/languageNames")>("@/services/ai/languageNames");
  return {
    ...detect,
    ...names,
    MIN_OFFER_CONFIDENCE: 0.05,
    translateMessage,
    setTranslationPref,
    getTranslationPrefs: vi.fn(async (): Promise<TranslationPrefs> => prefs.value),
    onTranslationPrefsChanged: (listener: () => void) => {
      prefListeners.add(listener);
      return () => prefListeners.delete(listener);
    },
  };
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
import { TRANSLATE_MESSAGE_EVENT } from "./useMessageTranslation";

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
};

function show(message: DbMessage = makeMessage(), props: { isLast?: boolean } = {}) {
  return render(<MessageItem message={message} isLast={props.isLast ?? true} blockImages={false} />);
}

const shownHtml = () => screen.getByTestId("email-renderer").getAttribute("data-html");
const shownText = () => screen.getByTestId("email-renderer").getAttribute("data-text");
const offerButton = () => screen.findByRole("button", { name: "Traduci in italiano" });

beforeEach(() => {
  vi.clearAllMocks();
  usable.value = true;
  prefs.value = { target: "it", always: [], never: [] };
  prefListeners.clear();
  useTranslationStore.setState({ byMessage: {} });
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

  it("stops the translation when the message goes away", async () => {
    let signal: AbortSignal | undefined;
    translateMessage.mockImplementation((_message: unknown, _target: string, opts: { signal?: AbortSignal }) => {
      signal = opts.signal;
      return new Promise(() => {});
    });
    const view = show();
    fireEvent.click(await offerButton());
    await waitFor(() => expect(signal).toBeDefined());

    view.unmount();

    expect(signal?.aborted).toBe(true);
    expect(useTranslationStore.getState().byMessage[translationStateKey("a1", "m1")]?.status).toBe("idle");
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
