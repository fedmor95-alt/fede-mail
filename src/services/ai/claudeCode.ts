import { invoke } from "@tauri-apps/api/core";
import { AiError } from "./errors";

/** The Claude Code program installed on this computer (see `src-tauri/src/claude_code.rs`). */
export interface ClaudeCodeStatus {
  installed: boolean;
  /** Signed in with a Claude plan. */
  signedIn: boolean;
  /** The plan's name as the program gives it, for example "max". */
  plan: string | null;
}

export const CLAUDE_CODE_URL = "https://claude.com/claude-code";
export const NOT_INSTALLED =
  "Claude Code non è installato su questo computer. Installalo da claude.com/claude-code e riprova.";
export const NOT_SIGNED_IN =
  "Claude Code non è collegato al tuo abbonamento. In Impostazioni > AI premi «Accedi con Claude».";
export const CLAUDE_CODE_FAILED = "Claude Code non ha completato la richiesta. Riprova.";

/** What the commands reject with, as an error for the user. */
export function claudeCodeFailure(err: unknown): AiError {
  const reason = typeof err === "string" ? err : err instanceof Error ? err.message : "";
  if (reason === "cancelled") return new AiError("ABORTED");
  if (reason === "timeout") return new AiError("TIMEOUT");
  if (reason === "not_installed") return new AiError("NOT_CONFIGURED", NOT_INSTALLED);
  return new AiError("BAD_RESPONSE", CLAUDE_CODE_FAILED, reason);
}

export async function readClaudeCodeStatus(): Promise<ClaudeCodeStatus> {
  try {
    return await invoke<ClaudeCodeStatus>("claude_code_status");
  } catch (err) {
    throw claudeCodeFailure(err);
  }
}

/**
 * Runs Claude Code's own sign-in, which opens the browser, and returns once
 * it is signed in. The credentials stay with the program.
 */
export async function signInWithClaudeCode(signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new AiError("ABORTED");
  const id = crypto.randomUUID();
  const cancel = () => void invoke("claude_code_cancel", { id }).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await invoke("claude_code_login", { id });
  } catch (err) {
    throw signal.aborted ? new AiError("ABORTED") : claudeCodeFailure(err);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
  if (signal.aborted) throw new AiError("ABORTED");
  if (!(await readClaudeCodeStatus()).signedIn) throw new AiError("AUTH_ERROR", NOT_SIGNED_IN);
}
