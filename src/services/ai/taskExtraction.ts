import { extractTaskFromThread as aiExtract } from "./aiService";
import { AiError } from "./errors";
import type { DbMessage } from "@/services/db/messages";
import type { TaskPriority } from "@/services/db/tasks";

export interface ExtractedTask {
  title: string;
  description: string | null;
  dueDate: number | null;
  priority: TaskPriority;
}

const VALID_PRIORITIES = new Set<TaskPriority>(["none", "low", "medium", "high", "urgent"]);

function followUp(messages: DbMessage[]): ExtractedTask {
  const subject = messages.find((m) => m.subject?.trim())?.subject?.trim() ?? "email";
  return { title: `Da seguire: ${subject}`, description: null, dueDate: null, priority: "medium" };
}

/**
 * Extract a task from a thread using AI. When no model manages to give a
 * usable answer the user still gets a task to edit ("Da seguire: …"); any
 * other failure (no account, bad key, no network) is thrown.
 */
export async function extractTask(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
  options: { signal?: AbortSignal } = {},
): Promise<ExtractedTask> {
  let raw: string;
  try {
    raw = await aiExtract(threadId, accountId, messages, options);
  } catch (err) {
    if (err instanceof AiError && err.code === "BAD_RESPONSE") return followUp(messages);
    throw err;
  }

  let parsed: { title?: unknown; description?: unknown; dueDate?: unknown; priority?: unknown };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return followUp(messages);
  }
  if (!parsed || typeof parsed !== "object") return followUp(messages);

  return {
    title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : followUp(messages).title,
    description: typeof parsed.description === "string" && parsed.description.trim() ? parsed.description : null,
    dueDate: typeof parsed.dueDate === "number" && Number.isFinite(parsed.dueDate) ? parsed.dueDate : null,
    priority: VALID_PRIORITIES.has(parsed.priority as TaskPriority) ? (parsed.priority as TaskPriority) : "medium",
  };
}
