import type { Editor } from "@tiptap/core";
import { getHTMLFromFragment } from "@tiptap/core";
import { closeHistory, redo, undo } from "@tiptap/pm/history";
import { Fragment, type Node as PMNode, type Slice } from "@tiptap/pm/model";
import { TextSelection, type EditorState, type Selection, type Transaction } from "@tiptap/pm/state";
import { StepMap } from "@tiptap/pm/transform";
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
import { aiWritingKey, setAiRange, isAiWritingTransaction, type AiRangePhase } from "./aiWritingExtension";
import { aiTextToHtml, htmlToFragment, replaceRangeWith, sanitizeAiHtml } from "./content";
import {
  findOwnText,
  fragmentToPlainText,
  hasFormatting,
  hasList,
  hideInlineLeaves,
  isInOwnArea,
  replacementRange,
  showInlineLeaves,
  sourceFragment,
  trimToWritten,
  wholeListItems,
  type DocRange,
} from "./scope";

/**
 * One AI writing job at a time on one editor.
 *
 * The text arrives in pieces and is shown in the document as it comes, in
 * place of what it replaces. What is shown while it arrives never enters the
 * undo history: the finished text goes in as one step, so Ctrl+Z after it
 * (or "Annulla") brings the original back in one go and redo brings the text
 * back, and a job that is stopped or fails leaves the document, its undo and
 * its redo exactly as they were. While the text arrives the user can go on
 * writing anywhere else, and the cursor is moved only if they have not moved
 * it. Nothing of a job reaches the composer's store, the draft autosave or
 * the template shortcuts until it is done: one ordinary update is announced
 * then.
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
  /** Something the user should know about the text being written or just written. */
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

/** What a draft is written as, and from which messages. */
export interface AiConversation {
  kind: "new" | "reply" | "forward";
  messages: DbMessage[];
}

/**
 * The messages a draft opened again from the drafts folder answers. The
 * draft itself is the conversation's last message, written by the user: it
 * is left out. Empty when the draft starts a conversation.
 */
export function messagesBeforeDraft(messages: DbMessage[], ownAddresses: string[]): DbMessage[] {
  const last = messages[messages.length - 1];
  if (!last) return [];
  const own = new Set(ownAddresses.map((address) => address.trim().toLowerCase()).filter(Boolean));
  const from = (last.from_address ?? "").trim().toLowerCase();
  return own.size === 0 || !from || own.has(from) ? messages.slice(0, -1) : messages;
}

export const FORMATTING_LOST_NOTE = "La formattazione del testo originale non è stata mantenuta.";
export const IMAGE_LOST_NOTE = "Un'immagine che era nel testo è stata tolta: con Annulla torna tutto com'era.";
export const WRITING_HERE_NOTE = "Qui l'AI sta ancora scrivendo: aspetta che finisca, o premi Esc.";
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
  /** What was there. */
  original: Slice;
  /**
   * The editor as it would be had the job never touched it: document, undo
   * and redo as they were when it started, plus what the user has done
   * elsewhere since, and where the text worked on is in it. Null once
   * something was done that cannot be followed there.
   */
  untouched: { state: EditorState; range: DocRange } | null;
  /** Where the job's text is in the document, as far as the engine has followed it. */
  live: DocRange;
  /** The text to work on, as plain text. */
  sourceText: string;
  /** The same as the editor's own markup, when a translation must keep its formatting. */
  sourceHtml: string | null;
  formattingLost: boolean;
  /** The text worked on holds a list: a single line of the answer that starts like an item is one. */
  listSource: boolean;
  /** The images of the text worked on: a model sees a token for each, and they are put back in its answer. */
  leaves: PMNode[];
  controller: AbortController;
  /** The text received so far. */
  received: string;
  /** The job has changed the document. */
  applied: boolean;
  /** The finished text is in the document, as one step of the undo history. */
  committed: boolean;
  /** The user has changed the document elsewhere while the text arrived. */
  userEdited: boolean;
  /** The user has moved the cursor while the text arrived: it is left where they put it. */
  userMoved: boolean;
  cancelPaint: (() => void) | null;
}

type JobResult = { text: string } | { html: string };

const NEW_MESSAGE: AiConversation = { kind: "new", messages: [] };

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
    // Keys pressed on the bar are the AI's, not the message's.
    this.bar.setAttribute("data-ai-writing-ui", "");
    // A destroyed editor has no storage to write in: the engine is born done.
    if (editor.isDestroyed) {
      this.destroyed = true;
      return;
    }
    editor.storage.aiWriting.bar = this.bar;
    editor.storage.aiWriting.onBlocked = this.onBlocked;
    editor.on("transaction", this.onTransaction);
  }

  /**
   * True when nothing can be done any more: the engine was destroyed, or its
   * editor was (a job found there is dropped: there is no document to put
   * anything back in).
   */
  private gone(): boolean {
    if (this.destroyed) return true;
    if (!this.editor.isDestroyed) return false;
    const job = this.job;
    this.job = null;
    job?.controller.abort();
    job?.cancelPaint?.();
    if (this.state.phase !== "idle") this.setState(IDLE);
    return true;
  }

  getState = (): AiWritingState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * The conversation being answered. It is read once and kept until the
   * editor is settled (sent, closed, given another message); `fresh` reads
   * it again, as every draft does: a message may have arrived meanwhile.
   */
  loadThread(context: AiWritingContext = this.options.getContext(), fresh = false): Promise<DbMessage[]> {
    if (context.messages) return Promise.resolve(context.messages);
    const thread = context.thread;
    if (!thread) return Promise.resolve([]);
    const key = `${thread.accountId}\n${thread.threadId}`;
    if (fresh || this.threadCache?.key !== key) {
      const messages = this.services.loadThread(thread.accountId, thread.threadId);
      // A failed load is tried again the next time it is needed.
      messages.catch(() => {
        if (this.threadCache?.messages === messages) this.threadCache = null;
      });
      this.threadCache = { key, messages };
    }
    return this.threadCache.messages;
  }

  /**
   * What a draft would be written as. A message opened as new in a
   * conversation is a reply taken up again from the drafts folder: it is
   * written as a reply to the messages before it. Rejects when the
   * conversation of a reply cannot be read.
   */
  async conversation(context: AiWritingContext = this.options.getContext(), fresh = false): Promise<AiConversation> {
    if (context.mode === "new") {
      if (!context.thread && !context.messages) return NEW_MESSAGE;
      try {
        const earlier = messagesBeforeDraft(await this.loadThread(context, fresh), context.ownAddresses ?? []);
        return earlier.length > 0 ? { kind: "reply", messages: earlier } : NEW_MESSAGE;
      } catch {
        // The draft can still be written as the new message it was opened as.
        return NEW_MESSAGE;
      }
    }
    const messages = await this.loadThread(context, fresh);
    return { kind: context.mode === "forward" ? "forward" : "reply", messages };
  }

  /** Starts a job. Ignored while another one is writing. */
  run(request: AiWritingRequest): void {
    if (this.gone() || this.state.phase === "working") return;
    // Text left to be judged counts as kept once something else is asked.
    this.job = null;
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
    if (this.gone()) return;
    const job = this.job;
    if (this.state.phase !== "working" || !job) return;
    this.endJob(job);
    this.restore(job, null);
    // What the user wrote elsewhere meanwhile reaches the composer now.
    if (job.userEdited) this.announceUpdate();
    this.setState(IDLE);
  }

  /** Keeps the text just written (or closes the notice of a failed job). */
  keep(): void {
    if (this.gone()) return;
    if (this.state.phase !== "review" && this.state.phase !== "error") return;
    this.job = null;
    this.clearRange();
    this.setState(IDLE);
  }

  /** Throws away the text just written and puts the original back. */
  discard(): void {
    if (this.gone()) return;
    const job = this.job;
    if (this.state.phase !== "review" || !job) {
      if (this.state.phase === "error") this.keep();
      return;
    }
    this.job = null;
    this.restore(job, null);
    this.announceUpdate();
    this.setState(IDLE);
  }

  /** Does the last job again, from the original text and in the same place. */
  retry(): void {
    if (this.gone()) return;
    const request = this.state.request;
    const previous = this.job;
    if (!request || (this.state.phase !== "review" && this.state.phase !== "error")) return;
    this.job = null;
    let target = previous?.target ?? null;
    if (this.state.phase === "review" && previous) {
      target = this.restore(previous, null);
      this.announceUpdate();
    } else {
      this.clearRange();
    }
    this.setState(IDLE);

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
    if (this.gone()) return;
    if (this.state.phase === "working") this.stop();
    else if (this.state.phase !== "idle") this.keep();
    // The next message, or the same conversation opened again, is read afresh.
    this.threadCache = null;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.settle();
    this.destroyed = true;
    this.job?.controller.abort();
    this.job?.cancelPaint?.();
    this.job = null;
    this.editor.off("transaction", this.onTransaction);
    if (!this.editor.isDestroyed) {
      const storage = this.editor.storage.aiWriting;
      if (storage.bar === this.bar) storage.bar = null;
      if (storage.onBlocked === this.onBlocked) storage.onBlocked = null;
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
      const inOwnArea = own.areas.some((area) => selection.from >= area.from && selection.from <= area.to);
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

    let written: DocRange | null;
    if (request.scope === "selection") {
      // The blank ends of a selection, and the paragraph boundary it was
      // dragged over, are not part of the text: the paragraph next to it
      // would be glued to the new one.
      written =
        !selection.empty && isInOwnArea(doc, selection.from, selection.to)
          ? trimToWritten(doc, { from: selection.from, to: selection.to })
          : null;
    } else {
      written = own.text;
    }
    if (!written) return null;
    const source = wholeListItems(doc, written);
    return this.makeJob(request, source, replacementRange(doc, source));
  }

  private makeJob(request: AiWritingRequest, source: DocRange, target: DocRange): Job | null {
    const state = this.editor.state;
    const { doc, schema } = state;
    const leaves: PMNode[] = [];
    const content =
      request.kind === "write" ? Fragment.empty : hideInlineLeaves(sourceFragment(doc, source), schema, leaves);
    const sourceText = fragmentToPlainText(content);
    // A picture on its own is no text to work on.
    if (request.kind !== "write" && !/\S/.test(sourceText.replace(/\[img-\d+\]/g, ""))) return null;

    // A translation keeps bold, links and lists by working on the markup;
    // a rewrite is plain text, and says so when something was lost.
    const formatted = request.kind !== "write" && hasFormatting(doc, source, { lists: request.kind === "translate" });
    return {
      request,
      target,
      original: doc.slice(target.from, target.to),
      untouched: { state, range: target },
      live: target,
      sourceText,
      sourceHtml: request.kind === "translate" && formatted ? getHTMLFromFragment(content, schema) : null,
      formattingLost: request.kind === "rewrite" && formatted,
      listSource: hasList(content),
      leaves,
      controller: new AbortController(),
      received: "",
      applied: false,
      committed: false,
      userEdited: false,
      userMoved: false,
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
    let conversation: AiConversation;
    try {
      // Read again at every draft: the conversation may have gone on since the last one.
      conversation = await this.conversation(context, true);
    } catch {
      throw new AiError("BAD_RESPONSE", THREAD_UNREADABLE_MESSAGE);
    }
    if (job.controller.signal.aborted) throw new AiError("ABORTED");
    const styleProfile = context.accountId ? await this.services.writingStyle(context.accountId) : null;
    if (job.controller.signal.aborted) throw new AiError("ABORTED");
    try {
      return {
        text: await this.services.draft(
          {
            kind: conversation.kind,
            instructions: request.instructions,
            thread: conversation.messages,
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

  /** The editor content of a model's answer, with the images of the original back in their places. */
  private contentOf(job: Job, html: string): { fragment: Fragment; missing: number } {
    const shown = new Set<number>();
    const fragment = showInlineLeaves(htmlToFragment(html, this.editor.state.schema), job.leaves, shown);
    return { fragment, missing: job.leaves.length - shown.size };
  }

  /**
   * Shows the text received so far, in place of what the job replaces. It is
   * not a step of the undo history: only the finished text is.
   */
  private paint(job: Job): void {
    if (this.job !== job || this.state.phase !== "working" || this.editor.isDestroyed) return;
    const html = aiTextToHtml(job.received, { singleItemLists: job.listSource });
    if (!html) return;
    const view = this.editor.view;
    const current = aiWritingKey.getState(view.state);
    if (!current) return;
    const { fragment } = this.contentOf(job, html);
    if (fragment.size === 0) return;

    const tr = view.state.tr;
    const range = replaceRangeWith(tr, current, fragment);
    // The cursor follows the text, unless the user has put it somewhere else.
    if (!job.userMoved) tr.setSelection(TextSelection.near(tr.doc.resolve(range.to), -1));
    setAiRange(tr, { ...range, phase: "working" });
    tr.setMeta("addToHistory", false).setMeta("preventUpdate", true);
    view.dispatch(tr);
    job.applied = true;
    job.live = range;
    if (this.state.waiting) this.setState({ ...this.state, waiting: false });
  }

  private commit(job: Job, result: JobResult): void {
    this.endJob(job, false);
    if (this.gone()) return;
    const html =
      "text" in result ? aiTextToHtml(result.text, { singleItemLists: job.listSource }) : sanitizeAiHtml(result.html);
    const written = html ? this.contentOf(job, html) : null;
    if (!written || written.fragment.size === 0) {
      this.fail(job, new AiError("BAD_RESPONSE"));
      return;
    }

    // The original goes back first, out of the history: the finished text
    // then takes its place as one step, whatever was shown while it arrived.
    const view = this.editor.view;
    const where = this.restore(job, "working");
    const tr = view.state.tr;
    const range = replaceRangeWith(tr, where, written.fragment);
    closeHistory(tr);
    if (!job.userMoved) tr.setSelection(TextSelection.near(tr.doc.resolve(range.to), -1));
    setAiRange(tr, { ...range, phase: "review" });
    tr.setMeta("preventUpdate", true);
    view.dispatch(tr);
    // What the user types next is a step of its own, even right beside this text.
    view.dispatch(closeHistory(view.state.tr));
    job.applied = true;
    job.committed = true;

    this.job = job;
    this.setState({
      ...IDLE,
      phase: "review",
      request: job.request,
      note: written.missing > 0 ? IMAGE_LOST_NOTE : job.formattingLost ? FORMATTING_LOST_NOTE : null,
    });
    this.announceUpdate();
  }

  private fail(job: Job, err: unknown): void {
    const stoppedByUser = job.controller.signal.aborted;
    this.endJob(job, false);
    if (this.gone()) return;
    if (stoppedByUser) {
      this.restore(job, null);
      if (job.userEdited) this.announceUpdate();
      this.setState(IDLE);
      return;
    }
    // Kept for "Riprova": the request, and the place it applies to.
    job.target = this.restore(job, "error");
    if (job.userEdited) this.announceUpdate();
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
   * The editor as it would be without the job, when it can simply be put
   * back: the text is still arriving (nothing of it is in the undo history)
   * and everything else that happened meanwhile was followed. Document, undo
   * and redo are then exactly the ones the user would have without the job.
   */
  private rewindTo(job: Job, where: DocRange): { state: EditorState; range: DocRange } | null {
    const untouched = job.untouched;
    const live = this.editor.view.state;
    if (job.committed || !untouched || live.plugins !== untouched.state.plugins) return null;
    if (!job.userEdited) return untouched;
    // Nothing of the user's is put at risk: around the job's text the two
    // documents must be the same, or the text goes back the plain way.
    const { doc } = untouched.state;
    const { range } = untouched;
    const same =
      where.from === range.from &&
      live.doc.slice(0, where.from).eq(doc.slice(0, range.from)) &&
      live.doc.slice(where.to).eq(doc.slice(range.to));
    return same ? untouched : null;
  }

  /**
   * Does in the untouched editor what the user has just done in the real one
   * while the text arrives: the same change, where it falls there, or the
   * same step back or forward in the undo history.
   */
  private follow(job: Job, transaction: Transaction): void {
    const untouched = job.untouched;
    const before = job.live;
    const marked = aiWritingKey.getState(this.editor.state);
    if (marked) job.live = { from: marked.from, to: marked.to };
    if (!untouched) return;
    try {
      const { state } = untouched;
      let tr: Transaction | null = null;
      const move = historyMove(transaction, state);
      if (move) {
        (move === "redo" ? redo : undo)(state, (done) => {
          tr = done;
        });
      } else if (transaction.docChanged) {
        let live = before;
        let range = untouched.range;
        const replayed = state.tr;
        for (const step of transaction.steps) {
          // From a place in the document with the job's text to the same place without it.
          const mapped = step.map(new StepMap([live.from, live.to - live.from, range.to - range.from]));
          if (!mapped) throw new Error("A change that has no place without the job's text");
          replayed.step(mapped);
          live = mapRange(live, step.getMap());
          range = mapRange(range, mapped.getMap());
        }
        replayed.setTime(transaction.time);
        for (const key of ["addToHistory", "composition"]) {
          const value: unknown = transaction.getMeta(key);
          if (value !== undefined) replayed.setMeta(key, value);
        }
        tr = replayed;
      } else {
        return;
      }
      if (!tr) throw new Error("A step of the history that is not there without the job's text");
      const applied = state.applyTransaction(tr);
      let range = untouched.range;
      for (const each of applied.transactions) {
        for (const map of each.mapping.maps) range = mapRange(range, map);
      }
      job.untouched = { state: applied.state, range };
    } catch {
      // The text goes back the plain way: in its place, with the user's changes as they are.
      job.untouched = null;
    }
  }

  /**
   * Puts back what the job replaced and leaves the stretch marked as `phase`
   * (or not marked at all). Returns where the original text is now.
   */
  private restore(job: Job, phase: AiRangePhase | null): DocRange {
    const view = this.editor.view;
    const marked = aiWritingKey.getState(view.state);
    const where: DocRange = marked ? { from: marked.from, to: marked.to } : job.target;
    const mark = (range: DocRange) => (phase ? { ...range, phase } : null);
    if (!job.applied) {
      this.setRange(mark(where));
      return where;
    }
    job.applied = false;

    const untouched = this.rewindTo(job, where);
    if (untouched) {
      let { state } = untouched;
      if (job.userMoved) {
        // The cursor stays where the user put it, in the document as it is again.
        const moved = selectionAfter(view.state.selection, where, untouched.range, state.doc);
        if (moved) state = state.apply(state.tr.setSelection(moved));
      }
      view.updateState(state);
      // Said as a transaction, so that whoever follows the editor looks again.
      view.dispatch(setAiRange(view.state.tr, mark(untouched.range)).setMeta("preventUpdate", true));
      return untouched.range;
    }

    let restored: DocRange | null = null;
    const dispatch = (tr: Transaction) => {
      restored = { from: tr.mapping.map(where.from, -1), to: tr.mapping.map(where.to, 1) };
      view.dispatch(setAiRange(tr, mark(restored)).setMeta("preventUpdate", true));
    };
    // The finished text is one step of the history: it is taken back as an
    // undo of that step, and redo brings it back (an "Annulla" pressed by
    // mistake is not the end of the text).
    const undone = job.committed && undo(view.state, dispatch);
    job.committed = false;
    if (!undone) {
      // Only the job's own stretch goes back, and whatever else changed stays.
      dispatch(view.state.tr.replace(where.from, where.to, job.original).setMeta("addToHistory", false));
    }
    return restored ?? where;
  }

  /** The one ordinary update of a job: what the composer saves and what the autosave sees. */
  private announceUpdate(): void {
    if (this.editor.isDestroyed) return;
    const state = this.editor.state;
    // Marked as the engine's own: the text is not something the user typed.
    const transaction = setAiRange(state.tr, aiWritingKey.getState(state) ?? null);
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

  /** A key was pressed where the text is being written: the bar says why nothing happened. */
  private onBlocked = (): void => {
    const job = this.job;
    if (!job || this.state.phase !== "working" || this.state.note) return;
    queueMicrotask(() => {
      if (this.job !== job || this.state.phase !== "working" || this.state.note) return;
      this.setState({ ...this.state, note: WRITING_HERE_NOTE });
    });
  };

  private onTransaction = ({ transaction }: { transaction: Transaction }): void => {
    if (isAiWritingTransaction(transaction)) return;
    const job = this.job;
    if (this.state.phase === "working" && job) {
      if (transaction.docChanged) job.userEdited = true;
      if (transaction.selectionSet) job.userMoved = true;
      this.follow(job, transaction);
      return;
    }
    // Typing anywhere after a job keeps its text (and closes a failed job's notice).
    if ((this.state.phase === "review" || this.state.phase === "error") && transaction.docChanged) this.keep();
  };
}

function mapRange(range: DocRange, map: StepMap): DocRange {
  return { from: map.map(range.from, -1), to: map.map(range.to, 1) };
}

/** Whether a transaction is a step back or forward in the undo history, and which. */
function historyMove(transaction: Transaction, state: EditorState): "undo" | "redo" | null {
  for (const plugin of state.plugins) {
    const meta: unknown = transaction.getMeta(plugin);
    if (meta && typeof meta === "object" && "historyState" in meta) {
      return (meta as { redo?: boolean }).redo ? "redo" : "undo";
    }
  }
  return null;
}

/**
 * Where a selection ends up when the stretch `from` of the document becomes
 * the stretch `to` (they start at the same place): what is before it stays,
 * what is after it moves with the text, what was inside it goes to its end.
 */
function selectionAfter(selection: Selection, from: DocRange, to: DocRange, doc: PMNode): Selection | null {
  const shift = (pos: number) => {
    const moved = pos <= from.from ? pos : pos >= from.to ? pos + (to.to - from.to) : to.to;
    return Math.min(Math.max(moved, 0), doc.content.size);
  };
  try {
    return TextSelection.between(doc.resolve(shift(selection.anchor)), doc.resolve(shift(selection.head)));
  } catch {
    return null;
  }
}
