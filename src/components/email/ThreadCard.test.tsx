import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { ThreadCard } from "./ThreadCard";
import type { Thread } from "@/stores/threadStore";

vi.mock("@dnd-kit/core", () => ({
  useDraggable: () => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    isDragging: false,
  }),
}));

vi.mock("@/stores/threadStore", () => ({
  useThreadStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) =>
      selector({
        selectedThreadIds: new Set(),
        toggleThreadSelection: vi.fn(),
        selectThreadRange: vi.fn(),
      }),
    { getState: () => ({ selectedThreadIds: new Set() }) },
  ),
}));

const ui = vi.hoisted(() => ({ emailDensity: "default" }));

vi.mock("@/stores/uiStore", () => ({
  useUIStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ emailDensity: ui.emailDensity }),
}));

vi.mock("@/hooks/useRouteNavigation", () => ({
  useActiveLabel: () => "inbox",
}));

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "t1",
    accountId: "a1",
    subject: "Test subject",
    snippet: "Test snippet",
    lastMessageAt: Date.now(),
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isPinned: false,
    isMuted: false,
    hasAttachments: false,
    labelIds: ["INBOX"],
    fromName: "Alice",
    fromAddress: "alice@example.com",
    ...overrides,
  };
}

describe("ThreadCard", () => {
  const onClick = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    ui.emailDensity = "default";
  });

  it("renders sender name and subject", () => {
    render(<ThreadCard thread={makeThread()} isSelected={false} onClick={onClick} />);
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("Test subject")).toBeInTheDocument();
  });

  it("applies red background for spam threads", () => {
    const { container } = render(
      <ThreadCard
        thread={makeThread({ labelIds: ["SPAM"] })}
        isSelected={false}
        onClick={onClick}
      />,
    );
    const button = container.querySelector("button")!;
    expect(button.className).toContain("bg-red-500/8");
  });

  it("does not apply red background for non-spam threads", () => {
    const { container } = render(
      <ThreadCard
        thread={makeThread({ labelIds: ["INBOX"] })}
        isSelected={false}
        onClick={onClick}
      />,
    );
    const button = container.querySelector("button")!;
    expect(button.className).not.toContain("bg-red-500");
  });

  it("applies red background for spam even when thread has other labels", () => {
    const { container } = render(
      <ThreadCard
        thread={makeThread({ labelIds: ["INBOX", "SPAM", "IMPORTANT"] })}
        isSelected={false}
        onClick={onClick}
      />,
    );
    const button = container.querySelector("button")!;
    expect(button.className).toContain("bg-red-500/8");
  });

  describe("the AI one-line summary", () => {
    it("takes the place of the preview, marked as AI", () => {
      render(
        <ThreadCard
          thread={makeThread({ snippet: "Buongiorno, le scrivo per" })}
          isSelected={false}
          onClick={onClick}
          aiSummary="Anna chiede il preventivo entro venerdì"
        />,
      );

      const line = screen.getByText("Anna chiede il preventivo entro venerdì");
      expect(line.textContent).toBe("✦ Anna chiede il preventivo entro venerdì");
      expect(screen.queryByText("Buongiorno, le scrivo per")).toBeNull();
    });

    it("keeps the original preview and the AI note in the tooltip", () => {
      render(
        <ThreadCard
          thread={makeThread({ snippet: "Buongiorno, le scrivo per" })}
          isSelected={false}
          onClick={onClick}
          aiSummary="Anna chiede il preventivo entro venerdì"
        />,
      );

      expect(screen.getByText("Anna chiede il preventivo entro venerdì")).toHaveAttribute(
        "title",
        "Buongiorno, le scrivo per\n\nGenerato dall'AI: può contenere errori",
      );
    });

    it("leaves the preview as it is when there is no summary", () => {
      render(<ThreadCard thread={makeThread({ snippet: "Buongiorno, le scrivo per" })} isSelected={false} onClick={onClick} />);

      const line = screen.getByText("Buongiorno, le scrivo per");
      expect(line.textContent).toBe("Buongiorno, le scrivo per");
      expect(line).not.toHaveAttribute("title");
    });

    it("stays hidden with the preview line in the compact density", () => {
      ui.emailDensity = "compact";
      render(
        <ThreadCard
          thread={makeThread()}
          isSelected={false}
          onClick={onClick}
          aiSummary="Anna chiede il preventivo entro venerdì"
        />,
      );

      expect(screen.getByText("Anna chiede il preventivo entro venerdì").parentElement?.className).toContain("hidden");
    });

    it("shows the model's text as text, never as markup", () => {
      const { container } = render(
        <ThreadCard thread={makeThread()} isSelected={false} onClick={onClick} aiSummary={'<img src=x onerror="alert(1)"> ciao'} />,
      );

      expect(container.querySelector("img")).toBeNull();
      expect(screen.getByText(/<img src=x/)).toBeInTheDocument();
    });
  });
});
