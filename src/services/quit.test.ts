import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (_command: string) => {}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./emailActions", () => ({ sendEmail: vi.fn(), flushPendingUndo: vi.fn(async () => []) }));
vi.mock("./composer/draftAutoSave", () => ({ flushDraft: vi.fn(async () => {}) }));
vi.mock("./composer/composerWindow", () => ({ openComposerWindow: vi.fn(async () => {}) }));

import { useComposerStore } from "@/stores/composerStore";
import { sendOrReopen, sendWithUndo } from "./composer/undoSend";
import { flushPendingUndo, sendEmail } from "./emailActions";
import { finishAndQuit } from "./quit";

const reopen = vi.fn();
const send = () => sendWithUndo(5000, async () => void (await sendOrReopen("a", "raw", undefined, reopen)), reopen);
const commands = () => invoke.mock.calls.map(([command]) => command);

beforeEach(() => {
  vi.clearAllMocks();
  useComposerStore.setState({ sendError: null, undoSendTimer: null, undoSendVisible: false });
});

describe("closing the app", () => {
  it("sends what was waiting, then quits", async () => {
    vi.mocked(sendEmail).mockResolvedValue({ success: true });
    send();
    await finishAndQuit();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(flushPendingUndo).toHaveBeenCalled();
    expect(commands()).toEqual(["hold_quit", "release_quit", "quit_app"]);
  });

  it("stays open with the message when it cannot be sent", async () => {
    vi.mocked(sendEmail).mockResolvedValue({ success: false, error: "login failed" });
    send();
    await finishAndQuit();
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(commands().at(-1)).toBe("keep_open");
    expect(commands()).not.toContain("quit_app");
  });

  it("quits the next time, when the error was already told", async () => {
    useComposerStore.setState({ sendError: "login failed" });
    await finishAndQuit();
    expect(commands()).toEqual(["quit_app"]);
  });
});
