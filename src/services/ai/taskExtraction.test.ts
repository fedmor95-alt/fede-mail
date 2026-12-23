import { describe, it, expect, beforeEach, vi } from "vitest";
import { extractTask } from "./taskExtraction";
import { AiError } from "./errors";
import { createMockDbMessage } from "@/test/mocks";

vi.mock("./aiService", () => ({
  extractTaskFromThread: vi.fn(),
}));

const { extractTaskFromThread } = await import("./aiService");

const messages = [createMockDbMessage({ subject: "Preventivo impianto" })];

beforeEach(() => {
  vi.clearAllMocks();
});

describe("taskExtraction", () => {
  it("parses a valid answer", async () => {
    vi.mocked(extractTaskFromThread).mockResolvedValue(
      '{"title": " Inviare il preventivo ", "description": "Entro venerdì", "dueDate": 1735689600, "priority": "high"}',
    );

    expect(await extractTask("t1", "acc1", messages)).toEqual({
      title: "Inviare il preventivo",
      description: "Entro venerdì",
      dueDate: 1735689600,
      priority: "high",
    });
  });

  it("fills in what the model left out or got wrong", async () => {
    vi.mocked(extractTaskFromThread).mockResolvedValue(
      '{"title": "Chiamare Anna", "description": "", "dueDate": "domani", "priority": "super-urgent"}',
    );

    expect(await extractTask("t1", "acc1", messages)).toEqual({
      title: "Chiamare Anna",
      description: null,
      dueDate: null,
      priority: "medium",
    });
  });

  it("gives an editable follow-up task, in Italian, when no model gave a usable answer", async () => {
    vi.mocked(extractTaskFromThread).mockRejectedValue(new AiError("BAD_RESPONSE"));

    expect(await extractTask("t1", "acc1", messages)).toEqual({
      title: "Da seguire: Preventivo impianto",
      description: null,
      dueDate: null,
      priority: "medium",
    });
  });

  it("falls back the same way on text that is not JSON or has no title", async () => {
    vi.mocked(extractTaskFromThread).mockResolvedValue("not valid json");
    expect((await extractTask("t1", "acc1", messages)).title).toBe("Da seguire: Preventivo impianto");

    vi.mocked(extractTaskFromThread).mockResolvedValue('{"title": "", "priority": "low"}');
    const task = await extractTask("t1", "acc1", messages);
    expect(task.title).toBe("Da seguire: Preventivo impianto");
    expect(task.priority).toBe("low");
  });

  it("names the task after the mail when the thread has no subject", async () => {
    vi.mocked(extractTaskFromThread).mockRejectedValue(new AiError("BAD_RESPONSE"));
    const task = await extractTask("t1", "acc1", [createMockDbMessage({ subject: null })]);
    expect(task.title).toBe("Da seguire: email");
  });

  it("lets real failures through, so the user sees why", async () => {
    vi.mocked(extractTaskFromThread).mockRejectedValue(new AiError("AUTH_ERROR"));
    await expect(extractTask("t1", "acc1", messages)).rejects.toMatchObject({ code: "AUTH_ERROR" });

    vi.mocked(extractTaskFromThread).mockRejectedValue(new AiError("NOT_CONFIGURED"));
    await expect(extractTask("t1", "acc1", messages)).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
  });

  it("passes the abort signal on", async () => {
    vi.mocked(extractTaskFromThread).mockResolvedValue('{"title": "x"}');
    const controller = new AbortController();

    await extractTask("t1", "acc1", messages, { signal: controller.signal });

    expect(extractTaskFromThread).toHaveBeenCalledWith("t1", "acc1", messages, { signal: controller.signal });
  });
});
