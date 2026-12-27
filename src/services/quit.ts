import { invoke } from "@tauri-apps/api/core";
import { flushDraft } from "./composer/draftAutoSave";
import { finishSending } from "./composer/undoSend";
import { useComposerStore } from "@/stores/composerStore";
import { flushPendingUndo } from "./emailActions";

const FLUSH_MS = 4000;
const atMost = (work: Promise<unknown>) => Promise.race([work, new Promise((r) => setTimeout(r, FLUSH_MS))]);

/**
 * What must not be lost when a window goes away: messages that could still
 * be stopped with "Annulla" leave now, the last words of an open one are
 * saved as a draft, and deletes and archives still waiting are done. Sending
 * takes the time it takes: the app itself waits for it (see `lib.rs`).
 * False when a message could not be sent: it is open again, and must be seen.
 */
async function finishWork(): Promise<boolean> {
  // One told before does not hold the closing back.
  useComposerStore.setState({ sendError: null });
  try {
    await Promise.all([finishSending(), atMost(flushDraft())]);
    await atMost(flushPendingUndo());
  } catch (err) {
    console.error("Failed to finish before closing:", err);
  }
  return useComposerStore.getState().sendError === null;
}

/** The main window was closed: finish, then quit. */
export async function finishAndQuit(): Promise<void> {
  const done = await finishWork();
  await invoke(done ? "quit_app" : "keep_open").catch(() => {});
}

/** Conversation and message windows: they finish too, both when the app quits and when they are closed. */
export async function listenForClosing(): Promise<void> {
  const [{ listen }, { getCurrentWindow }] = await Promise.all([
    import("@tauri-apps/api/event"),
    import("@tauri-apps/api/window"),
  ]);
  const finish = async () => {
    await invoke("hold_quit").catch(() => {});
    const done = await finishWork();
    if (!done) await invoke("keep_open").catch(() => {});
    await invoke("release_quit").catch(() => {});
    return done;
  };
  await listen("app-closing", finish);
  await getCurrentWindow().listen("finish-and-close", async () => {
    if (await finish()) await getCurrentWindow().close();
  });
}
