import type { Editor } from "@tiptap/core";
import { getHTMLFromFragment } from "@tiptap/core";
import { closeHistory, undo } from "@tiptap/pm/history";
import type { Slice } from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { AiError, aiErrorMessage } from "@/services/ai/errors";
import {
  draftMessage,
  getWritingStyleForDraft,
  prepareWritingStyle,
  rewriteText,
  translateWriting,
  type RewriteAction,
} from "@/services/ai/inlineWriting";
import { loadThreadMessagesForAi } from "@/services/ai/context";
import type { DbMessage } from "@/services/db/messages";
import { sanitizeHtml } from "@/utils/sanitize";
import { aiWritingKey, setAiRange, isAiWritingTransaction, type AiRangePhase } from "./aiWritingExtension";
import { aiTextToHtml, htmlToFragment, replaceRangeWith } from "./content";
import { findOwnText, hasFormatting, isInOwnArea, rangeToPlainText, replacementRange, type DocRange } from "./scope";

/**
 * One AI writing job at a time on one editor.
 *
 * The text arrives in pieces and is written into the document as it comes,
 * in place of what it replaces. Every change a job makes goes into the same
 * undo step, so Ctrl+Z after it brings the original back in one go; stopping
 * a job, or a job that fails, takes that step back itself. While the text is
 * arriving nothing reaches the composer's store, the draft autosave or the
 * template shortcuts: one ordinary update is announced when the job is done.
 */

/** What the editor is being used for, read afresh at every job. */
export interface AiWritingContext {
  mode: "new" | "reply" | "replyAll" | "forward";
  /** The mailbox the message is sent from: its writing style is the one used. */
  accountId: string | null;
  /** The conversation being answered, in the mailbox it lives in. */
  thread: { accountId: string; threadId: string } | null;
  /** The conversation's messages, when the caller already has them. */
  messages?: DbMessage[];
  subject?: string;
  to?: string[];
  cc?: string[];
  /** Who is writing. */
  writer?: { name?: string | null; email?: string | null };
  /** A signature is added under the text when the message is sent. */
  hasSignature?: boolean;
  /** The user's own addresses: mail sent from them is not mail received. */
  ownAddresses?: string[];
}

export type AiWritingRequest =
  /** Rewrites the selection, or everything the user wrote when `scope` is "own". */
  | { kind: "rewrite"; action: RewriteAction; instruction?: string; scope: "selection" | "own" }
  | { kind: "translate"; lang: string; scope: "selection" | "own" }
  /** Writes a message from the user's notes, at the cursor. */
  | { kind: "write"; instructions: string };

export interface AiWritingState {
  phase: "idle" | AiRangePhase;
  /** The job that is running, has just finished or has failed. */
  request: AiWritingRequest | null;
  /** While working: no text has arrived yet. */
  waiting: boolean;
  /** While working: another model has started over. */
  restarted: boolean;
  /** The sentence to show when the job failed. */
  error: string | null;
  /** Something the user should know about the text just written. */
  note: string | null;
}

/** The calls a job makes. Replaceable, so the engine can be exercised without a model. */
export interface AiWritingServices {
  rewrite: typeof rewriteText;
  draft: typeof draftMessage;
  translate: typeof translateWriting;
  loadThread: typeof loadThreadMessagesForAi;
  writingStyle: typeof getWritingStyleForDraft;
  prepareWritingStyle: typeof prepareWritingStyle;
}

export interface AiWritingEngineOptions {
  getContext: () => AiWritingContext;
  services?: Partial<AiWritingServices>;
  /** Runs `paint` before the next repaint and returns how to call it off. */
  schedule?: (paint: () => void) => () => void;
}

export const FORMATTING_LOST_NOTE = "La formattazione del testo originale non è stata mantenuta.";
export const NO_TEXT_MESSAGE = "Non c'è testo tuo su cui lavorare.";
export const THREAD_UNREADABLE_MESSAGE = "Non riesco a leggere la conversazione. Riprova.";

const IDLE: AiWritingState = {
  phase: "idle",
  request: null,
  waiting: false,
  restarted: false,
  error: null,
  note: null,
};

const DEFAULT_SERVICES: AiWritingServices = {
  rewrite: rewriteText,
  draft: draftMessage,
  translate: translateWriting,
  loadThread: loadThreadMessagesForAi,
  writingStyle: getWritingStyleForDraft,
  prepareWritingStyle,
};

function onNextFrame(paint: () => void): () => void {
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(id);
  }
  const id = setTimeout(paint, 16);
  return () => clearTimeout(id);
}

interface Job {
  request: AiWritingRequest;
  /** Where the new text goes, in the document as it was when the job started. */
  target: DocRange;
  /** What was there, to put back if the history cannot. */
  original: Slice;
  /** The text to work on, as plain text. */
  sourceText: string;
  /** The same as the editor's own markup, when a translation must keep its formatting. */
  sourceHtml: string | null;
  formattingLost: boolean;
  controller: AbortController;
  /** The text received so far. */
  received: string;
  /** The job has changed the document. */
  applied: boolean;
  /** One time for all the job's changes: it keeps them in one undo step. */
  time: number;
  cancelPaint: (() => void) | null;
}

type JobResult = { text: string } | { html: string };

export class AiWritingEngine {
  private state: AiWritingState = IDLE;
  private job: Job | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly services: AiWritingServices;
  private readonly schedule: (paint: () => void) => () => void;
  private threadCache: { key: string; messages: Promise<DbMessage[]> } | null = null;
  private destroyed = false;
  /** The element the bar under the AI text is drawn in. */
  readonly bar: HTMLElement;

  constructor(
    private readonly editor: Editor,
    private readonly options: AiWritingEngineOptions,
  ) {
    this.services = { ...DEFAULT_SERVICES, ...options.services };
    this.schedule = options.schedule ?? onNextFrame;
    this.bar = document.createElement("div");
    this.bar.setAttribute("data-ai-writing-bar", "");
    editor.storage.aiWriting.bar = this.bar;
    editor.on("transaction", this.onTransaction);
  }

  getState = (): AiWritingState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** The conversation being answered, loaded once for each conversation. */
  loadThread(context: AiWritingContext = this.options.getContext()): Promise<DbMessage[]> {
    if (context.messages) return Promise.resolve(context.messages);
    const thread = context.thread;
    if (!thread) return Promise.resolve([]);
    const key = `${thread.accountId}\n${thread.threadId}`;
    if (this.threadCache?.key !== key) {
      const messages = this.services.loadThread(thread.accountId, thread.threadId);
      // A failed load is tried again the next time it is needed.
      messages.catch(() => {
        if (this.threadCache?.messages === messages) this.threadCache = null;
      });
      this.threadCache = { key, messages };
    }
    return this.threadCache.messages;
  }

  /** Starts a job. Ignored while another one is writing. */
  run(request: AiWritingRequest): void {
    if (this.destroyed || this.editor.isDestroyed || this.state.phase === "working") return;
    // Text left to be judged counts as kept once something else is asked.
    this.clearRange();

    const job = this.prepare(request);
    if (!job) {
      this.setRange({ ...this.fallbackRange(), phase: "error" });
      this.setState({ ...IDLE, phase: "error", request: null, error: NO_TEXT_MESSAGE });
      return;
    }

    this.launch(job);
  }

  /** Stops the job that is writing and puts the original text back. */
  stop(): void {
    const job = this.job;
    if (this.state.phase !== "working" || !job) return;
    this.endJob(job);
    this.restore(job, null);
    this.setState(IDLE);
  }

  /** Keeps the text just written (or closes the notice of a failed job). */
  keep(): void {
    if (this.state.phase !== "review" && this.state.phase !== "error") return;
    this.job = null;
    this.clearRange();
    this.setState(IDLE);
  }

  /** Throws away the text just written and puts the original back. */
  discard(): void {
    const job = this.job;
    if (this.state.phase !== "review" || !job) {
      if (this.state.phase === "error") this.keep();
      return;
    }
    this.job = null;
    const undone = this.restore(job, null);
    if (undone) this.announceUpdate(undone);
    this.setState(IDLE);
  }

  /** Does the last job again, from the original text and in the same place. */
  retry(): void {
    const request = this.state.request;
    const previous = this.job;
    if (!request || (this.state.phase !== "review" && this.state.phase !== "error")) return;
    this.job = null;
    if (this.state.phase === "review" && previous) {
      const undone = this.restore(previous, null);
      if (undone) this.announceUpdate(undone);
    } else {
      this.clearRange();
    }
    this.setState(IDLE);

    const target = previous?.target;
    const job =
      target && target.to <= this.editor.state.doc.content.size ? this.makeJob(request, target, target) : null;
    if (job) this.launch(job);
    else this.run(request);
  }

  /**
   * Leaves the document in a state that can be sent or closed: a job that is
   * still writing is stopped and its original text put back; text already
   * written counts as kept.
   */
  settle(): void {
    if (this.state.phase === "working") this.stop();
    else if (this.state.phase !== "idle") this.keep();
  }

  destroy(): void {
    if (this.destroyed) return;
    if (!this.editor.isDestroyed) this.settle();
    this.destroyed = true;
    this.job?.controller.abort();
    this.job?.cancelPaint?.();
    this.job = null;
    this.editor.off("transaction", this.onTransaction);
    if (!this.editor.isDestroyed && this.editor.storage.aiWriting.bar === this.bar) {
      this.editor.storage.aiWriting.bar = null;
    }
    this.listeners.clear();
  }

  // -------------------------------------------------------------------------

  private launch(job: Job): void {
    this.job = job;
    this.setRange({ ...job.target, phase: "working" });
    this.setState({ ...IDLE, phase: "working", request: job.request, waiting: true });
    void this.produce(job).then(
      (result) => {
        if (this.job === job) this.commit(job, result);
      },
      (err: unknown) => {
        if (this.job === job) this.fail(job, err);
      },
    );
  }

  /** Works out where a request applies. Null when there is no text of the user's for it. */
  private prepare(request: AiWritingRequest): Job | null {
    const { doc, selection } = this.editor.state;
    const own = findOwnText(doc);

    if (request.kind === "write") {
      const inOwnArea = selection.from >= own.area.from && selection.from <= own.area.to;
      let pos = own.area.from;
      // With nothing written yet the message starts at the top, whichever blank line the cursor is on.
      if (own.text && inOwnArea && selection.$from.parent.isTextblock) {
        pos = selection.from;
      } else if (own.area.to > own.area.from) {
        // The first place text can go in the user's area.
        const first = TextSelection.near(doc.resolve(own.area.from), 1).from;
        pos = Math.min(first, own.area.to);
      }
      return this.makeJob(request, { from: pos, to: pos }, { from: pos, to: pos });
    }

    let source: DocRange | null;
    if (request.scope === "selection") {
      source =
        !selection.empty && isInOwnArea(doc, selection.from, selection.to)
          ? { from: selection.from, to: selection.to }
          : null;
    } else {
      source = own.text;
    }
    if (!source) return null;
    return this.makeJob(request, source, replacementRange(doc, source));
  }

  private makeJob(request: AiWritingRequest, source: DocRange, target: DocRange): Job | null {
    const { doc, schema } = this.editor.state;
    const sourceText = request.kind === "write" ? "" : rangeToPlainText(doc, source);
    if (request.kind !== "write" && !sourceText) return null;

    // A translation keeps bold, links and lists by working on the markup;
    // a rewrite is plain text, and says so when something was lost.
    const formatted = request.kind !== "write" && hasFormatting(doc, source, { lists: request.kind === "translate" });
    return {
      request,
      target,
      original: doc.slice(target.from, target.to),
      sourceText,
      sourceHtml:
        request.kind === "translate" && formatted
          ? getHTMLFromFragment(doc.slice(source.from, source.to).content, schema)
          : null,
      formattingLost: request.kind === "rewrite" && formatted,
      controller: new AbortController(),
      received: "",
      applied: false,
      time: Date.now(),
      cancelPaint: null,
    };
  }

  private async produce(job: Job): Promise<JobResult> {
    const { request } = job;
    const io = {
      signal: job.controller.signal,
      onDelta: (text: string) => this.receive(job, text),
      onRestart: () => this.restart(job),
    };

    if (request.kind === "rewrite") {
      return { text: await this.services.rewrite(job.sourceText, request.action, { ...io, instruction: request.instruction }) };
    }

    if (request.kind === "translate") {
      if (job.sourceHtml !== null) {
        return { html: await this.services.translate(job.sourceHtml, request.lang, { signal: io.signal, format: "html" }) };
      }
      return { text: await this.services.translate(job.sourceText, request.lang, { ...io, format: "text" }) };
    }

    const context = this.options.getContext();
    const kind = context.mode === "new" ? "new" : context.mode === "forward" ? "forward" : "reply";
    let thread: DbMessage[] = [];
    if (kind !== "new") {
      try {
        thread = await this.loadThread(context);
      } catch {
        throw new AiError("BAD_RESPONSE", THREAD_UNREADABLE_MESSAGE);
      }
    }
    if (job.controller.signal.aborted) throw new AiError("ABORTED");
    const styleProfile = context.accountId ? await this.services.writingStyle(context.accountId) : null;
    if (job.controller.signal.aborted) throw new AiError("ABORTED");
    try {
      return {
        text: await this.services.draft(
          {
            kind,
            instructions: request.instructions,
            thread,
            subject: context.subject,
            to: context.to,
            cc: context.cc,
            writer: context.writer,
            hasSignature: context.hasSignature,
            styleProfile,
          },
          io,
        ),
      };
    } finally {
      // Missing today, the description of how the user writes is there for the next draft.
      if (context.accountId && !styleProfile) void this.services.prepareWritingStyle(context.accountId);
    }
  }

  private receive(job: Job, text: string): void {
    if (this.job !== job || this.state.phase !== "working") return;
    job.received += text;
    job.cancelPaint ??= this.schedule(() => {
      job.cancelPaint = null;
      this.paint(job);
    });
  }

  private restart(job: Job): void {
    if (this.job !== job || this.state.phase !== "working") return;
    job.received = "";
    job.cancelPaint?.();
    job.cancelPaint = null;
    this.setState({ ...this.state, waiting: true, restarted: true });
  }

  /** Shows the text received so far, in place of what the job replaces. */
  private paint(job: Job): void {
    if (this.job !== job || this.state.phase !== "working" || this.editor.isDestroyed) return;
    const html = aiTextToHtml(job.received);
    if (!html) return;
    this.write(job, html, "working");
    if (this.state.waiting) this.setState({ ...this.state, waiting: false });
  }

  private commit(job: Job, result: JobResult): void {
    this.endJob(job, false);
    if (this.editor.isDestroyed) return;
    const html = "text" in result ? aiTextToHtml(result.text) : sanitizeHtml(result.html);
    const tr = html ? this.write(job, html, "review") : null;
    if (!tr) {
      this.fail(job, new AiError("BAD_RESPONSE"));
      return;
    }
    this.job = job;
    this.setState({
      ...IDLE,
      phase: "review",
      request: job.request,
      note: job.formattingLost ? FORMATTING_LOST_NOTE : null,
    });
    this.announceUpdate(tr);
  }

  private fail(job: Job, err: unknown): void {
    const stoppedByUser = job.controller.signal.aborted;
    this.endJob(job, false);
    if (this.editor.isDestroyed) return;
    if (stoppedByUser) {
      this.restore(job, null);
      this.setState(IDLE);
      return;
    }
    this.restore(job, { ...job.target, phase: "error" });
    // Kept for "Riprova": the request, and the place it applies to.
    this.job = job;
    this.setState({ ...IDLE, phase: "error", request: job.request, error: aiErrorMessage(err) });
  }

  /** Stops the model and any pending repaint. */
  private endJob(job: Job, abort = true): void {
    if (abort) job.controller.abort();
    job.cancelPaint?.();
    job.cancelPaint = null;
    if (this.job === job) this.job = null;
  }

  /**
   * Replaces the job's stretch of the document with `html`. Returns the
   * transaction, or null when the content came out empty.
   */
  private write(job: Job, html: string, phase: AiRangePhase): Transaction | null {
    const view = this.editor.view;
    const current = aiWritingKey.getState(view.state);
    if (!current) return null;
    const fragment = htmlToFragment(html, view.state.schema);
    if (fragment.size === 0) return null;

    const tr = view.state.tr;
    const range = replaceRangeWith(tr, current, fragment);
    // A step of its own in the undo history, however long the text takes to arrive.
    if (!job.applied) closeHistory(tr);
    tr.setTime(job.time);
    // The cursor follows the text; undoing the job brings the user's selection back with the original.
    tr.setSelection(TextSelection.near(tr.doc.resolve(range.to), -1));
    setAiRange(tr, { ...range, phase });
    tr.setMeta("preventUpdate", true);
    view.dispatch(tr);
    job.applied = true;
    // What the user types next is a step of its own, even right beside this text.
    if (phase === "review") view.dispatch(closeHistory(view.state.tr));
    return tr;
  }

  /**
   * Puts back what the job replaced, by undoing its step, and leaves `next`
   * as the marked stretch. Returns the transaction when the document changed.
   */
  private restore(job: Job, next: { from: number; to: number; phase: AiRangePhase } | null): Transaction | null {
    const view = this.editor.view;
    if (!job.applied) {
      this.setRange(next);
      return null;
    }
    job.applied = false;
    let restored: Transaction | null = null;
    const dispatch = (tr: Transaction) => {
      restored = tr;
      view.dispatch(setAiRange(tr, next).setMeta("preventUpdate", true));
    };
    if (undo(view.state, dispatch)) return restored;

    // No undo history in this editor: the saved original goes back by hand.
    const current = aiWritingKey.getState(view.state);
    if (!current) return null;
    const tr = view.state.tr.replaceRange(current.from, current.to, job.original);
    dispatch(tr);
    return restored;
  }

  /** The one ordinary update of a job: what the composer saves and what the autosave sees. */
  private announceUpdate(transaction: Transaction): void {
    if (this.editor.isDestroyed) return;
    this.editor.emit("update", { editor: this.editor, transaction, appendedTransactions: [] });
  }

  private fallbackRange(): DocRange {
    const { area } = findOwnText(this.editor.state.doc);
    return { from: area.to, to: area.to };
  }

  private setRange(range: { from: number; to: number; phase: AiRangePhase } | null): void {
    if (this.editor.isDestroyed) return;
    const view = this.editor.view;
    if (!range && !aiWritingKey.getState(view.state)) return;
    view.dispatch(setAiRange(view.state.tr, range));
  }

  private clearRange(): void {
    this.setRange(null);
  }

  private setState(next: AiWritingState): void {
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }

  /** Typing anywhere after a job keeps its text (and closes a failed job's notice). */
  private onTransaction = ({ transaction }: { transaction: Transaction }): void => {
    if (this.state.phase !== "review" && this.state.phase !== "error") return;
    if (!transaction.docChanged || isAiWritingTransaction(transaction)) return;
    this.keep();
  };
}
