import { describe, it, expect, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";

/**
 * The three panels of the right slot are the real ones here: none may bring
 * a width of its own, or the slot (which sets it) would change size from one
 * tab to the next and move the tabs and the mail with it.
 */

vi.mock("@/services/db/contacts", () => ({
  getContactByEmail: vi.fn(async () => null),
  getContactStats: vi.fn(async () => ({ emailCount: 0, firstEmail: null, lastEmail: null })),
  getRecentThreadsWithContact: vi.fn(async () => []),
  upsertContact: vi.fn(async () => {}),
  updateContact: vi.fn(async () => {}),
  updateContactNotes: vi.fn(async () => {}),
  getAttachmentsFromContact: vi.fn(async () => []),
  getContactsFromSameDomain: vi.fn(async () => []),
  getLatestAuthResult: vi.fn(async () => null),
}));
vi.mock("@/services/db/notificationVips", () => ({
  isVipSender: vi.fn(async () => false),
  addVipSender: vi.fn(async () => {}),
  removeVipSender: vi.fn(async () => {}),
}));
vi.mock("@/services/contacts/gravatar", () => ({ fetchAndCacheGravatarUrl: vi.fn(async () => null) }));
vi.mock("@/services/db/threads", () => ({ getThreadById: vi.fn(), getThreadLabelIds: vi.fn() }));
vi.mock("@/services/db/tasks", () => ({
  getTasksForThread: vi.fn(async () => []),
  insertTask: vi.fn(),
  completeTask: vi.fn(),
  uncompleteTask: vi.fn(),
  deleteTask: vi.fn(),
  getSubtasks: vi.fn(async () => []),
}));
vi.mock("@/services/tasks/taskManager", () => ({ handleRecurringTaskCompletion: vi.fn() }));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn(async () => null), setSetting: vi.fn(async () => {}) }));
vi.mock("@/services/db/sendAsAliases", () => ({ getAliasesForAccount: vi.fn(async () => []) }));
vi.mock("@/router/navigate", () => ({ navigateToThread: vi.fn(), navigateToLabel: vi.fn(), navigateBack: vi.fn() }));
vi.mock("@/services/ai/assistantSession", () => ({ askAssistant: vi.fn(), regenerateAssistant: vi.fn(), stopAssistant: vi.fn() }));

import { AssistantPanel } from "@/components/assistant/AssistantPanel";
import { TaskSidebar } from "@/components/tasks/TaskSidebar";
import { ContactSidebar } from "./ContactSidebar";

/** The width classes of an element, with or without a breakpoint in front. */
const widths = (el: Element) => el.className.split(/\s+/).filter((c) => /(^|:)w-/.test(c));

describe("the panels of the right slot", () => {
  it.each([
    ["the assistant", <AssistantPanel accountId="acc-1" threadId="t-1" messages={[]} onClose={() => {}} />],
    ["the contact", <ContactSidebar email="giulia@example.com" name="Giulia" accountId="acc-1" onClose={() => {}} />],
    ["the tasks", <TaskSidebar accountId="acc-1" threadId="t-1" />],
  ])("%s fills the slot and has no width of its own", async (_name, panel) => {
    const { container } = render(<div>{panel}</div>);
    await waitFor(() => expect(container.firstElementChild?.firstElementChild).not.toBeNull());
    const root = container.firstElementChild!.firstElementChild!;
    expect(widths(root)).toEqual(["w-full"]);
  });
});
