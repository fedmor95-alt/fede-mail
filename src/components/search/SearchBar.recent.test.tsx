import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => new Map<string, string>());
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => db.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => void db.set(key, value)),
  deleteSetting: vi.fn(async (key: string) => void db.delete(key)),
}));
vi.mock("@/services/search/unifiedSearch", () => ({ runUnifiedSearch: vi.fn(() => () => {}) }));
vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: () => false }));

import { SearchBar } from "./SearchBar";
import { runUnifiedSearch } from "@/services/search/unifiedSearch";
import { useThreadStore } from "@/stores/threadStore";

const saved = () => JSON.parse(db.get("recent_searches") ?? "[]") as string[];
const box = () => screen.getByRole("combobox");
const options = () => screen.queryAllByRole("option").map((o) => o.textContent);
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const searched = () => vi.mocked(runUnifiedSearch).mock.calls.map((call) => call[0]);

beforeEach(() => {
  vi.clearAllMocks();
  db.clear();
  useThreadStore.getState().clearSearch();
});

describe("recent searches", () => {
  it("are listed under the empty box, newest first, and searched when pressed", async () => {
    db.set("recent_searches", JSON.stringify(["fattura", "from:anna"]));
    render(<SearchBar />);
    expect(options()).toEqual([]);

    act(() => box().focus());
    await waitFor(() => expect(options()).toEqual(["fattura", "from:anna"]));
    fireEvent.click(screen.getByRole("option", { name: "from:anna" }));

    expect(searched()).toEqual(["from:anna"]);
    expect(box()).toHaveValue("from:anna");
    expect(options()).toEqual([]);
    await waitFor(() => expect(saved()).toEqual(["from:anna", "fattura"]));
  });

  it("remember where the user stopped, not every key", async () => {
    render(<SearchBar />);
    act(() => box().focus());
    type("fatt");
    fireEvent.keyDown(box(), { key: "Enter" });
    type("fattura");
    fireEvent.blur(box());
    await waitFor(() => expect(saved()).toEqual(["fattura"]));

    type("");
    type("Rossi");
    fireEvent.blur(box());
    type("");
    type("FATTURA");
    fireEvent.blur(box());
    await waitFor(() => expect(saved()).toEqual(["FATTURA", "Rossi"]));
  });

  it("do not remember a search given up with Escape", async () => {
    render(<SearchBar />);
    act(() => box().focus());
    type("segreto");
    fireEvent.keyDown(box(), { key: "Escape" });
    await act(async () => {});
    expect(saved()).toEqual([]);
  });

  it("can be chosen and removed with the keyboard", async () => {
    db.set("recent_searches", JSON.stringify(["uno", "due", "tre"]));
    render(<SearchBar />);
    act(() => box().focus());
    await waitFor(() => expect(options()).toHaveLength(3));

    fireEvent.keyDown(box(), { key: "ArrowDown" });
    fireEvent.keyDown(box(), { key: "Delete" });
    await waitFor(() => expect(options()).toEqual(["due", "tre"]));
    fireEvent.keyDown(box(), { key: "ArrowDown" });
    fireEvent.keyDown(box(), { key: "ArrowDown" });
    fireEvent.keyDown(box(), { key: "Enter" });

    expect(searched()).toEqual(["tre"]);
  });

  it("can be removed one by one or all together", async () => {
    db.set("recent_searches", JSON.stringify(["uno", "due", "tre"]));
    render(<SearchBar />);
    act(() => box().focus());
    await waitFor(() => expect(options()).toHaveLength(3));

    fireEvent.click(screen.getByRole("button", { name: /Togli «due»/ }));
    await waitFor(() => expect(options()).toEqual(["uno", "tre"]));
    fireEvent.click(screen.getByRole("button", { name: "Cancella tutte" }));
    await waitFor(() => expect(options()).toEqual([]));
    expect(db.has("recent_searches")).toBe(false);
  });

  it("keep the last eight, and survive a damaged list", async () => {
    db.set("recent_searches", "{rotto");
    render(<SearchBar />);
    for (let i = 1; i <= 10; i++) {
      type("");
      type(`ricerca ${i}x`);
      fireEvent.blur(box());
    }
    await waitFor(() => expect(saved()).toHaveLength(8));
    expect(saved()[0]).toBe("ricerca 10x");
  });
});
