import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { CategoryTabs } from "./CategoryTabs";

vi.mock("@/services/db/threadCategories", () => ({
  ALL_CATEGORIES: ["Primary", "Updates", "Promotions", "Social", "Newsletters"],
}));

// jsdom does not provide ResizeObserver or scrollIntoView
beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;

  Element.prototype.scrollIntoView = vi.fn();
});

describe("CategoryTabs", () => {
  const onCategoryChange = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders the whole inbox and the 5 category tabs", () => {
    render(
      <CategoryTabs
        activeCategory="Primary"
        onCategoryChange={onCategoryChange}
      />,
    );

    expect(screen.getByText("Tutte")).toBeInTheDocument();
    expect(screen.getByText("Principale")).toBeInTheDocument();
    expect(screen.getByText("Aggiornamenti")).toBeInTheDocument();
    expect(screen.getByText("Promozioni")).toBeInTheDocument();
    expect(screen.getByText("Social")).toBeInTheDocument();
    expect(screen.getByText("Newsletter")).toBeInTheDocument();
  });

  it("highlights the active category", () => {
    render(
      <CategoryTabs
        activeCategory="Updates"
        onCategoryChange={onCategoryChange}
      />,
    );

    const updatesBtn = screen.getByText("Aggiornamenti").closest("button");
    expect(updatesBtn?.className).toContain("text-accent");

    const primaryBtn = screen.getByText("Principale").closest("button");
    expect(primaryBtn?.className).toContain("text-text-tertiary");
  });

  it("calls onCategoryChange when a tab is clicked", () => {
    render(
      <CategoryTabs
        activeCategory="Primary"
        onCategoryChange={onCategoryChange}
      />,
    );

    fireEvent.click(screen.getByText("Social"));
    expect(onCategoryChange).toHaveBeenCalledWith("Social");
  });

  it("shows unread count badges when provided", () => {
    render(
      <CategoryTabs
        activeCategory="Primary"
        onCategoryChange={onCategoryChange}
        unreadCounts={{ Updates: 5, Promotions: 12 }}
      />,
    );

    expect(screen.getByText("5")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
  });

  it("does not show unread badge for zero counts", () => {
    render(
      <CategoryTabs
        activeCategory="Primary"
        onCategoryChange={onCategoryChange}
        unreadCounts={{ Primary: 0, Updates: 3 }}
      />,
    );

    // "3" should be shown, but "0" should not
    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });
});
