import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

const { usable, prefs, setTranslationPref, setTranslationTarget } = vi.hoisted(() => ({
  usable: { value: true },
  prefs: { value: { target: "it", always: ["en"], never: ["de", "es"] } as { target: string; always: string[]; never: string[] } | null },
  setTranslationPref: vi.fn(),
  setTranslationTarget: vi.fn(),
}));

vi.mock("@/hooks/translationShared", () => ({
  useTranslationUsable: () => usable.value,
  useTranslationPrefs: (enabled: boolean) => (enabled ? prefs.value : null),
}));
vi.mock("@/services/ai/translationPrefs", () => ({ setTranslationPref, setTranslationTarget }));

import { TranslationSettings } from "./TranslationSettings";

beforeEach(() => {
  vi.clearAllMocks();
  usable.value = true;
  prefs.value = { target: "it", always: ["en"], never: ["de", "es"] };
  setTranslationPref.mockResolvedValue(undefined);
  setTranslationTarget.mockResolvedValue(undefined);
});

describe("TranslationSettings", () => {
  it("shows the language messages are translated into and lets it be changed", () => {
    render(<TranslationSettings />);

    const select = screen.getByLabelText("Traduci i messaggi in") as HTMLSelectElement;
    expect(select.value).toBe("it");
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Italiano",
      "Inglese",
      "Francese",
      "Tedesco",
      "Spagnolo",
      "Portoghese",
    ]);

    fireEvent.change(select, { target: { value: "en" } });
    expect(setTranslationTarget).toHaveBeenCalledWith("en");
  });

  it("keeps a target that is not among the usual ones", () => {
    prefs.value = { target: "nl", always: [], never: [] };
    render(<TranslationSettings />);

    const select = screen.getByLabelText("Traduci i messaggi in") as HTMLSelectElement;
    expect(select.value).toBe("nl");
    expect(within(select).getAllByRole("option")[0]!.textContent).toBe("Olandese");
  });

  it("lists the languages translated always and never, and takes one back without translating anything", () => {
    render(<TranslationSettings />);

    expect(screen.getByText("Traduci sempre")).toBeInTheDocument();
    expect(screen.getByText("Non tradurre mai")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Inglese", "Tedesco", "Spagnolo"]);

    fireEvent.click(screen.getByRole("button", { name: "Torna a proporre la traduzione: tedesco" }));
    expect(setTranslationPref).toHaveBeenCalledWith("de", "ask");

    fireEvent.click(screen.getByRole("button", { name: "Non tradurre più da solo: inglese" }));
    expect(setTranslationPref).toHaveBeenCalledWith("en", "ask");
  });

  it("says where the lists come from while they are empty", () => {
    prefs.value = { target: "it", always: [], never: [] };
    render(<TranslationSettings />);

    expect(screen.queryByText("Traduci sempre")).not.toBeInTheDocument();
    expect(screen.queryByText("Non tradurre mai")).not.toBeInTheDocument();
    expect(screen.getByText(/si scelgono dal menu dell'avviso sopra un messaggio/)).toBeInTheDocument();
  });

  it("says so in Italian when a choice cannot be saved", async () => {
    setTranslationTarget.mockRejectedValue(new Error("SQLITE_BUSY: database is locked"));
    render(<TranslationSettings />);

    fireEvent.change(screen.getByLabelText("Traduci i messaggi in"), { target: { value: "fr" } });

    expect(await screen.findByText("Non sono riuscito a salvare la scelta. Riprova.")).toBeInTheDocument();
    expect(screen.queryByText(/SQLITE/)).not.toBeInTheDocument();
  });

  it("shows nothing while translation cannot be used", () => {
    usable.value = false;
    const { container } = render(<TranslationSettings />);

    expect(container).toBeEmptyDOMElement();
  });
});
