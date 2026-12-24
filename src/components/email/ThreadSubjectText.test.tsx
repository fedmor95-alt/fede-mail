import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen } from "@testing-library/react";

const { usable } = vi.hoisted(() => ({ usable: { value: true } }));
vi.mock("@/hooks/translationShared", () => ({ useTranslationUsable: () => usable.value }));

import { ThreadSubjectText } from "./ThreadSubjectText";
import { translationStateKey, useTranslationStore } from "@/stores/translationStore";
import { createMockDbMessage } from "@/test/mocks/entities.mock";

const AI_MARK = "Generato dall'AI: può contenere errori";

const first = createMockDbMessage({ id: "m1", account_id: "a1", thread_id: "t1", subject: "Updated proposal" });
const reply = createMockDbMessage({ id: "m2", account_id: "a1", thread_id: "t1", subject: "Re: Updated proposal" });

function translated(id: string, subject: string | null, extra: Record<string, unknown> = {}) {
  act(() => {
    useTranslationStore.getState().update(translationStateKey("a1", id), {
      status: "done",
      targetLang: "it",
      result: { subject, bodyHtml: null, bodyText: "testo", servedBy: null, fromCache: false, untranslated: 0, stopped: null },
      ...extra,
    });
  });
}

function show(subject: string | null = "Updated proposal", messages = [first, reply]) {
  return render(
    <h1>
      <ThreadSubjectText subject={subject} messages={messages} />
    </h1>,
  );
}

beforeEach(() => {
  usable.value = true;
  useTranslationStore.setState({ byMessage: {} });
});

describe("ThreadSubjectText", () => {
  it("shows the subject as it is while nothing is translated", () => {
    show();
    expect(screen.getByRole("heading")).toHaveTextContent("Updated proposal");
    expect(screen.queryByTitle(AI_MARK)).not.toBeInTheDocument();
  });

  it("says when there is no subject", () => {
    show(null);
    expect(screen.getByRole("heading")).toHaveTextContent("(Nessun oggetto)");
  });

  it("shows the translated subject, marked as written by AI, while a message is shown translated", () => {
    show();
    translated("m1", "Proposta aggiornata");

    expect(screen.getByRole("heading")).toHaveTextContent("Proposta aggiornata");
    expect(screen.getByTitle(AI_MARK)).toBeInTheDocument();
    // The original is one hover away.
    expect(screen.getByTitle("Oggetto originale: Updated proposal")).toBeInTheDocument();
  });

  it("goes back to the original with «Mostra originale», or when the translation is closed", () => {
    show();
    translated("m1", "Proposta aggiornata");
    translated("m1", "Proposta aggiornata", { showOriginal: true });
    expect(screen.getByRole("heading")).toHaveTextContent("Updated proposal");
    expect(screen.queryByTitle(AI_MARK)).not.toBeInTheDocument();

    translated("m1", "Proposta aggiornata", { showOriginal: false });
    expect(screen.getByRole("heading")).toHaveTextContent("Proposta aggiornata");
    act(() => useTranslationStore.getState().reset(translationStateKey("a1", "m1")));
    expect(screen.getByRole("heading")).toHaveTextContent("Updated proposal");
  });

  it("uses a reply's translation without its «Re:», since the title has none", () => {
    show();
    translated("m2", "Re: Proposta aggiornata");

    expect(screen.getByTitle("Oggetto originale: Updated proposal").textContent).toBe("Proposta aggiornata");

    // A conversation whose own title starts with «Re:» keeps it.
    show("Re: Updated proposal", [reply]);
    expect(screen.getByTitle("Oggetto originale: Re: Updated proposal").textContent).toBe("Re: Proposta aggiornata");
  });

  it("ignores a message whose subject is not the conversation's, or was not changed by the translation", () => {
    const other = createMockDbMessage({ id: "m3", account_id: "a1", thread_id: "t1", subject: "Another matter" });
    show("Updated proposal", [first, other]);
    translated("m3", "Un'altra questione");
    expect(screen.getByRole("heading")).toHaveTextContent("Updated proposal");

    translated("m1", "Updated proposal");
    expect(screen.getByRole("heading")).toHaveTextContent("Updated proposal");
    expect(screen.queryByTitle(AI_MARK)).not.toBeInTheDocument();
  });

  it("shows the original while translation is switched off", () => {
    usable.value = false;
    show();
    translated("m1", "Proposta aggiornata");

    expect(screen.getByRole("heading")).toHaveTextContent("Updated proposal");
  });
});
