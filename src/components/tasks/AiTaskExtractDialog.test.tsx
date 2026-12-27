import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/services/ai/taskExtraction", () => ({ extractTask: vi.fn(() => new Promise(() => {})) }));
vi.mock("@/services/db/tasks", () => ({ insertTask: vi.fn(), getIncompleteTaskCount: vi.fn() }));

import { AiTaskExtractDialog } from "./AiTaskExtractDialog";

it("has a close button that says what it is", () => {
  const onClose = vi.fn();
  render(<AiTaskExtractDialog threadId="t1" accountId="acc1" messages={[]} onClose={onClose} />);
  fireEvent.click(screen.getByRole("button", { name: "Chiudi" }));
  expect(onClose).toHaveBeenCalled();
});
