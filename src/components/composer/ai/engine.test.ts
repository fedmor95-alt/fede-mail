import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiError } from "@/services/ai/errors";
import type { DbMessage } from "@/services/db/messages";
import { aiWritingKey, isAiWritingTransaction } from "./aiWritingExtension";
import {
  AiWritingEngine,
  FORMATTING_LOST_NOTE,
  IMAGE_LOST_NOTE,
  NO_TEXT_MESSAGE,
  THREAD_UNREADABLE_MESSAGE,
  WRITING_HERE_NOTE,
  messagesBeforeDraft,
  type AiWritingContext,
  type AiWritingServices,
} from "./engine";
import { createTestEditor, flatReplyQuote, forwardQuote, positionOf, replyQuote, selectText } from "./testEditor";

interface Call {
  args: unknown[];
  options: { signal?: AbortSignal; onDelta?: (text: string) => void; onRestart?: () => void; [key: string]: unknown };
  resolve: (text: string) => void;
  reject: (err: unknown) => void;
}

/** A model call the test answers by hand: pieces first, then the whole text. */
function manualCall() {
  const calls: Call[] = [];
  const fn = vi.fn((...args: unknown[]) => {
    const options = (args[args.length - 1] ?? {}) as Call["options"];
    return new Promise<string>((resolve, reject) => {
      calls.push({ args, options, resolve, reject });
    });
  });
  return { fn, calls, last: () => calls[calls.length - 1]! };
}

let editor: Editor;
let engine: AiWritingEngine;
let context: AiWritingContext;
let rewrite: ReturnType<typeof manualCall>;
let draft: ReturnType<typeof manualCall>;
let translate: ReturnType<typeof manualCall>;
let loadThread: ReturnType<typeof vi.fn>;
let writingStyle: ReturnType<typeof vi.fn>;
let prepareWritingStyle: ReturnType<typeof vi.fn>;
let pendingPaint: (() => void) | null;
let updates: { html: string; ai: boolean }[];

function paint() {
  const run = pendingPaint;
  pendingPaint = null;
  run?.();
}

/** Lets the promises of a job settle. */
async function settled() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function setup(content: string, ctx: Partial<AiWritingContext> = {}) {
  editor = createTestEditor(content);
  context = { mode: "new", accountId: "acc-1", thread: null, ...ctx };
  updates = [];
  editor.on("update", ({ editor: ed, transaction }) => {
    updates.push({ html: ed.getHTML(), ai: isAiWritingTransaction(transaction) });
  });
  engine = new AiWritingEngine(editor, {
    getContext: () => context,
    services: {
      rewrite: rewrite.fn,
      draft: draft.fn,
      translate: translate.fn,
      loadThread,
      writingStyle,
      prepareWritingStyle,
    } as unknown as AiWritingServices,
    schedule: (run) => {
      pendingPaint = run;
      return () => {
        pendingPaint = null;
      };
    },
  });
}

beforeEach(() => {
  rewrite = manualCall();
  draft = manualCall();
  translate = manualCall();
  loadThread = vi.fn(async () => [] as DbMessage[]);
  writingStyle = vi.fn(async () => null);
  prepareWritingStyle = vi.fn(async () => undefined);
  pendingPaint = null;
});

afterEach(() => {
  engine?.destroy();
  editor?.destroy();
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("rewriting the selection", () => {
  it("writes the new text in place of the selection as it arrives, and announces it once at the end", async () => {
    setup("<p>Ciao Mario, ti scrivo per dirti che va bene.</p><p>A presto</p>");
    selectText(editor, "ti scrivo per dirti che va bene");

    engine.run({ kind: "rewrite", action: "shorten", scope: "selection" });

    expect(engine.getState()).toMatchObject({ phase: "working", waiting: true });
    expect(rewrite.fn).toHaveBeenCalledTimes(1);
    expect(rewrite.last().args[0]).toBe("ti scrivo per dirti che va bene");
    expect(rewrite.last().args[1]).toBe("shorten");

    rewrite.last().options.onDelta?.("va ");
    rewrite.last().options.onDelta?.("be");
    // Pieces are gathered until the next repaint.
    expect(editor.getHTML()).toBe("<p>Ciao Mario, ti scrivo per dirti che va bene.</p><p>A presto</p>");
    paint();
    expect(editor.getHTML()).toBe("<p>Ciao Mario, va be.</p><p>A presto</p>");
    expect(engine.getState()).toMatchObject({ phase: "working", waiting: false });

    rewrite.last().options.onDelta?.("ne");
    paint();
    expect(editor.getHTML()).toBe("<p>Ciao Mario, va bene.</p><p>A presto</p>");
    expect(updates).toEqual([]);

    rewrite.last().resolve("va benissimo");
    await settled();

    expect(editor.getHTML()).toBe("<p>Ciao Mario, va benissimo.</p><p>A presto</p>");
    expect(engine.getState()).toMatchObject({ phase: "review", error: null, note: null });
    expect(aiWritingKey.getState(editor.state)).toMatchObject({ phase: "review" });
    expect(updates).toEqual([{ html: "<p>Ciao Mario, va benissimo.</p><p>A presto</p>", ai: true }]);
  });

  it("is one undo step, however long the text takes to arrive", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-02-01T10:00:00Z"));
    setup("<p>Prima frase.</p>");
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, " Seconda frase da cambiare.");
    const original = editor.getHTML();
    expect(original).toBe("<p>Prima frase. Seconda frase da cambiare.</p>");
    vi.setSystemTime(new Date("2026-02-01T10:00:10Z"));
    selectText(editor, "Seconda frase da cambiare.");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    for (const piece of ["Una ", "frase ", "nuova", " e", " diversa."]) {
      // More than the half second after which the history starts a new step.
      vi.setSystemTime(Date.now() + 2000);
      rewrite.last().options.onDelta?.(piece);
      paint();
    }
    vi.setSystemTime(Date.now() + 2000);
    rewrite.last().resolve("Una frase nuova e diversa.");
    await settled();
    expect(editor.getHTML()).toBe("<p>Prima frase. Una frase nuova e diversa.</p>");

    editor.commands.undo();
    expect(editor.getHTML()).toBe(original);

    // The step before it is the user's own typing, untouched.
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>Prima frase.</p>");
  });

  it("keeps what the user types right after it in a step of its own", async () => {
    setup("<p>uno due tre quattro</p>");
    selectText(editor, "due tre");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().resolve("DUE TRE");
    await settled();
    editor.commands.insertContent("!");
    expect(editor.getHTML()).toBe("<p>uno DUE TRE! quattro</p>");

    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>uno DUE TRE quattro</p>");
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>uno due tre quattro</p>");
  });

  it("puts the original back when the user stops it", async () => {
    setup("<p>Ciao Mario, ti scrivo per dirti che va bene.</p>");
    const original = editor.getJSON();
    selectText(editor, "ti scrivo per dirti che va bene");

    engine.run({ kind: "rewrite", action: "formal", scope: "selection" });
    rewrite.last().options.onDelta?.("Le scrivo per conf");
    paint();
    expect(editor.getHTML()).toBe("<p>Ciao Mario, Le scrivo per conf.</p>");

    engine.stop();

    expect(rewrite.last().options.signal?.aborted).toBe(true);
    expect(editor.getJSON()).toEqual(original);
    expect(engine.getState().phase).toBe("idle");
    expect(aiWritingKey.getState(editor.state)).toBeNull();
    expect(updates).toEqual([]);

    // What still arrives from the stopped call changes nothing.
    rewrite.last().options.onDelta?.("ermare");
    paint();
    rewrite.last().reject(new AiError("ABORTED"));
    await settled();
    expect(editor.getJSON()).toEqual(original);
    expect(engine.getState().phase).toBe("idle");
    expect(updates).toEqual([]);
  });

  it("stops before any text has arrived without touching the document", () => {
    setup("<p>Testo da non toccare affatto.</p>");
    const original = editor.getJSON();
    selectText(editor, "Testo da non toccare");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    engine.stop();

    expect(editor.getJSON()).toEqual(original);
    expect(engine.getState().phase).toBe("idle");
    // Nothing of the job's is left in the undo history.
    editor.commands.undo();
    expect(editor.getJSON()).toEqual(original);
  });

  it("puts the original back and says why when the model fails", async () => {
    setup("<p>Ciao Mario, ti scrivo per dirti che va bene.</p>");
    const original = editor.getJSON();
    selectText(editor, "ti scrivo per dirti che va bene");

    engine.run({ kind: "rewrite", action: "friendly", scope: "selection" });
    rewrite.last().options.onDelta?.("volevo solo dir");
    paint();
    rewrite.last().reject(new AiError("RATE_LIMITED"));
    await settled();

    expect(editor.getJSON()).toEqual(original);
    expect(engine.getState()).toMatchObject({
      phase: "error",
      error: "Troppe richieste in poco tempo. Riprova tra un minuto.",
    });
    expect(aiWritingKey.getState(editor.state)).toMatchObject({ phase: "error" });
    expect(updates).toEqual([]);

    // "Riprova" asks again for the same text, in the same place.
    engine.retry();
    expect(rewrite.fn).toHaveBeenCalledTimes(2);
    expect(rewrite.last().args[0]).toBe("ti scrivo per dirti che va bene");
    expect(engine.getState().phase).toBe("working");
    rewrite.last().resolve("volevo solo dirti che va bene");
    await settled();

    expect(editor.getHTML()).toBe("<p>Ciao Mario, volevo solo dirti che va bene.</p>");
    expect(engine.getState().phase).toBe("review");
  });

  it("shows an Italian sentence for an error that is not the app's own", async () => {
    setup("<p>Un testo qualsiasi da migliorare.</p>");
    selectText(editor, "Un testo qualsiasi");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().reject(new TypeError("Failed to fetch"));
    await settled();

    expect(engine.getState().phase).toBe("error");
    expect(engine.getState().error).toBe("Il servizio AI non è raggiungibile. Controlla la connessione.");
  });

  it("treats an empty answer as a failure and keeps the original", async () => {
    setup("<p>Un testo qualsiasi da migliorare.</p>");
    const original = editor.getJSON();
    selectText(editor, "Un testo qualsiasi");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().resolve("   ");
    await settled();

    expect(editor.getJSON()).toEqual(original);
    expect(engine.getState()).toMatchObject({
      phase: "error",
      error: "La risposta del modello non era utilizzabile. Riprova.",
    });
  });

  it("starts over when another model takes the place of the first", async () => {
    setup("<p>uno due tre quattro</p>");
    selectText(editor, "due tre");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().options.onDelta?.("XXXX");
    paint();
    rewrite.last().options.onRestart?.();
    expect(engine.getState()).toMatchObject({ waiting: true, restarted: true });
    rewrite.last().options.onDelta?.("DUE");
    paint();

    expect(editor.getHTML()).toBe("<p>uno DUE quattro</p>");
  });

  it("keeps the text being written to itself, and says why a key pressed in it did nothing", async () => {
    setup("<p>uno due tre quattro</p><p>coda</p>");
    selectText(editor, "due tre");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().options.onDelta?.("DUE");
    paint();
    // In the text being written, at its two ends, and the whole document replaced.
    editor.commands.insertContentAt(positionOf(editor, "DUE") + 1, "x");
    editor.commands.insertContentAt(positionOf(editor, "DUE"), "x");
    editor.commands.insertContentAt(positionOf(editor, "DUE") + 3, "x");
    editor.commands.setContent("<p>altro</p>");
    await settled();

    expect(editor.getHTML()).toBe("<p>uno DUE quattro</p><p>coda</p>");
    expect(updates).toEqual([]);
    expect(engine.getState()).toMatchObject({ phase: "working", note: WRITING_HERE_NOTE });

    rewrite.last().resolve("DUE TRE");
    await settled();
    expect(editor.getHTML()).toBe("<p>uno DUE TRE quattro</p><p>coda</p>");
    expect(engine.getState()).toMatchObject({ phase: "review", note: null });
  });

  it("lets the user go on writing anywhere else while the text arrives", async () => {
    setup("<p>uno due tre quattro</p><p>coda</p>");
    selectText(editor, "due tre");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().options.onDelta?.("DUE");
    paint();
    editor.commands.insertContentAt(positionOf(editor, "coda"), "in ");
    editor.commands.insertContentAt(1, "e ");
    expect(editor.getHTML()).toBe("<p>e uno DUE quattro</p><p>in coda</p>");

    rewrite.last().options.onDelta?.(" e TRE");
    paint();
    expect(editor.getHTML()).toBe("<p>e uno DUE e TRE quattro</p><p>in coda</p>");

    rewrite.last().resolve("DUE e TRE!");
    await settled();
    expect(editor.getHTML()).toBe("<p>e uno DUE e TRE! quattro</p><p>in coda</p>");
    expect(engine.getState().phase).toBe("review");
    // The job's one update carries what the user wrote meanwhile.
    expect(updates[updates.length - 1]).toEqual({ html: "<p>e uno DUE e TRE! quattro</p><p>in coda</p>", ai: true });

    // "Annulla" takes back the AI's text and nothing of the user's.
    engine.discard();
    expect(editor.getHTML()).toBe("<p>e uno due tre quattro</p><p>in coda</p>");
  });

  it("keeps what the user wrote elsewhere when the job is stopped, and announces it", () => {
    setup("<p>uno due tre quattro</p><p>coda</p>");
    selectText(editor, "due tre");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().options.onDelta?.("DUE\n\nTRE");
    paint();
    editor.commands.insertContentAt(positionOf(editor, "coda"), "in ");
    updates.length = 0;

    engine.stop();

    expect(editor.getHTML()).toBe("<p>uno due tre quattro</p><p>in coda</p>");
    expect(updates).toEqual([{ html: "<p>uno due tre quattro</p><p>in coda</p>", ai: true }]);
  });

  it("moves the cursor with the text only until the user puts it somewhere else", async () => {
    setup("<p>uno due tre quattro</p><p>coda del messaggio</p>");
    selectText(editor, "due tre");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().options.onDelta?.("DUE");
    paint();
    expect(editor.state.selection.from).toBe(positionOf(editor, "DUE") + 3);

    editor.commands.setTextSelection(positionOf(editor, "del messaggio"));
    rewrite.last().options.onDelta?.(" e TRE, con molte altre parole");
    paint();
    expect(editor.state.selection.from).toBe(positionOf(editor, "del messaggio"));

    rewrite.last().resolve("DUE e TRE, con molte altre parole ancora");
    await settled();
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.state.selection.from).toBe(positionOf(editor, "del messaggio"));
  });

  it("leaves the cursor where the user put it when the job is stopped", () => {
    setup("<p>uno due tre quattro</p><p>coda del messaggio</p>");
    selectText(editor, "due tre");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().options.onDelta?.("DUE e TRE, con molte altre parole");
    paint();
    editor.commands.setTextSelection(positionOf(editor, "del messaggio"));

    engine.stop();

    expect(editor.getHTML()).toBe("<p>uno due tre quattro</p><p>coda del messaggio</p>");
    expect(editor.state.selection.from).toBe(positionOf(editor, "del messaggio"));
  });

  it("ignores a second request while one is being written", () => {
    setup("<p>uno due tre quattro</p>");
    selectText(editor, "due tre");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    engine.run({ kind: "rewrite", action: "shorten", scope: "selection" });

    expect(rewrite.fn).toHaveBeenCalledTimes(1);
  });

  it("says when the formatting of the original was lost", async () => {
    setup("<p>Ciao, <strong>molto importante</strong> davvero.</p>");
    selectText(editor, "molto importante", "davvero");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().resolve("importantissimo");
    await settled();

    expect(engine.getState().note).toBe(FORMATTING_LOST_NOTE);
  });

  it("passes the user's own request on", () => {
    setup("<p>uno due tre quattro</p>");
    selectText(editor, "due tre");

    engine.run({ kind: "rewrite", action: "custom", instruction: "in maiuscolo", scope: "selection" });

    expect(rewrite.last().args[1]).toBe("custom");
    expect(rewrite.last().options.instruction).toBe("in maiuscolo");
  });

  it("refuses a selection that reaches into the quoted message", () => {
    setup(`<p>Va bene lunedì.</p>${replyQuote()}`);
    selectText(editor, "Va bene lunedì.", "Ciao, ci vediamo");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });

    expect(rewrite.fn).not.toHaveBeenCalled();
    expect(engine.getState()).toMatchObject({ phase: "error", error: NO_TEXT_MESSAGE });
  });
});

describe("after the text is written", () => {
  async function rewritten() {
    setup("<p>uno due tre quattro</p>");
    selectText(editor, "due tre");
    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().options.onDelta?.("DUE");
    paint();
    rewrite.last().resolve("DUE TRE");
    await settled();
    updates.length = 0;
  }

  it("keeps it", async () => {
    await rewritten();

    engine.keep();

    expect(editor.getHTML()).toBe("<p>uno DUE TRE quattro</p>");
    expect(engine.getState().phase).toBe("idle");
    expect(aiWritingKey.getState(editor.state)).toBeNull();
    expect(updates).toEqual([]);
  });

  it("throws it away, puts the original back and announces the change", async () => {
    await rewritten();

    engine.discard();

    expect(editor.getHTML()).toBe("<p>uno due tre quattro</p>");
    expect(engine.getState().phase).toBe("idle");
    expect(aiWritingKey.getState(editor.state)).toBeNull();
    expect(updates).toEqual([{ html: "<p>uno due tre quattro</p>", ai: true }]);
  });

  it("does it again from the original text", async () => {
    await rewritten();

    engine.retry();

    expect(editor.getHTML()).toBe("<p>uno due tre quattro</p>");
    expect(rewrite.fn).toHaveBeenCalledTimes(2);
    expect(rewrite.last().args[0]).toBe("due tre");
    rewrite.last().resolve("Due, tre");
    await settled();
    expect(editor.getHTML()).toBe("<p>uno Due, tre quattro</p>");

    // The second attempt too goes away in one step.
    engine.discard();
    expect(editor.getHTML()).toBe("<p>uno due tre quattro</p>");
  });

  it("counts as kept as soon as the user types somewhere else", async () => {
    await rewritten();

    editor.commands.insertContentAt(1, "zero ");

    expect(engine.getState().phase).toBe("idle");
    expect(aiWritingKey.getState(editor.state)).toBeNull();
    expect(editor.getHTML()).toBe("<p>zero uno DUE TRE quattro</p>");
    // The user's typing is an ordinary update, not the engine's.
    expect(updates).toEqual([{ html: "<p>zero uno DUE TRE quattro</p>", ai: false }]);
  });

  it("counts as kept when the document is sent or closed", async () => {
    await rewritten();

    engine.settle();

    expect(editor.getHTML()).toBe("<p>uno DUE TRE quattro</p>");
    expect(engine.getState().phase).toBe("idle");
  });

  it("is stopped, with the original back, when the document is sent while it is still arriving", () => {
    setup("<p>uno due tre quattro</p>");
    selectText(editor, "due tre");
    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().options.onDelta?.("DUE");
    paint();

    engine.settle();

    expect(editor.getHTML()).toBe("<p>uno due tre quattro</p>");
    expect(engine.getState().phase).toBe("idle");
    expect(rewrite.last().options.signal?.aborted).toBe(true);
  });
});

describe("working on everything the user wrote", () => {
  it("rewrites the user's text and leaves the quoted message alone", async () => {
    setup(`<p>ciao mario</p><p>va bene lunedi</p>${replyQuote()}`);
    const quoted = (html: string) => html.slice(html.indexOf("<div"), html.indexOf("</div>"));
    const quotedBefore = quoted(editor.getHTML());
    expect(quotedBefore).toContain("Il 1/2/2026");

    engine.run({ kind: "rewrite", action: "proofread", scope: "own" });

    expect(rewrite.last().args[0]).toBe("ciao mario\n\nva bene lunedi");
    rewrite.last().options.onDelta?.("Ciao Mario,");
    paint();
    rewrite.last().resolve("Ciao Mario,\n\nva bene lunedì.");
    await settled();

    const html = editor.getHTML();
    expect(html.startsWith("<p>Ciao Mario,</p><p>va bene lunedì.</p>")).toBe(true);
    expect(quoted(html)).toBe(quotedBefore);
    expect(html).toContain("Ciao, ci vediamo lunedì?");

    engine.discard();
    expect(editor.getHTML().startsWith("<p>ciao mario</p><p>va bene lunedi</p>")).toBe(true);
  });

  it("leaves a forwarded message that shares the paragraph alone", async () => {
    setup(`ti giro questo${forwardQuote()}`);

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });
    expect(rewrite.last().args[0]).toBe("ti giro questo");
    rewrite.last().resolve("Ti inoltro questo messaggio.");
    await settled();

    const text = editor.state.doc.textContent;
    expect(text.startsWith("Ti inoltro questo messaggio.---------- Messaggio inoltrato ---------")).toBe(true);
    expect(text).toContain("Testo del messaggio inoltrato.");
  });

  it("leaves a signature written in the document alone", async () => {
    setup("<p>ci sentiamo domani</p><p>--<br>Federico Bianchi</p>");

    engine.run({ kind: "rewrite", action: "formal", scope: "own" });
    expect(rewrite.last().args[0]).toBe("ci sentiamo domani");
    rewrite.last().resolve("Ci sentiamo domani.");
    await settled();

    expect(editor.getHTML()).toBe("<p>Ci sentiamo domani.</p><p>--<br>Federico Bianchi</p>");
  });

  it("says so when there is nothing of the user's to work on", () => {
    setup(replyQuote());

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });

    expect(rewrite.fn).not.toHaveBeenCalled();
    expect(engine.getState()).toMatchObject({ phase: "error", error: NO_TEXT_MESSAGE });
    engine.keep();
    expect(engine.getState().phase).toBe("idle");
  });
});

describe("translating", () => {
  it("translates plain text as text, piece by piece", async () => {
    setup(`<p>Va bene lunedì alle dieci.</p>${replyQuote()}`);

    engine.run({ kind: "translate", lang: "en", scope: "own" });

    expect(translate.last().args.slice(0, 2)).toEqual(["Va bene lunedì alle dieci.", "en"]);
    expect(translate.last().options.format).toBe("text");
    translate.last().options.onDelta?.("Monday at ten");
    paint();
    expect(editor.getHTML().startsWith("<p>Monday at ten</p>")).toBe(true);
    translate.last().resolve("Monday at ten is fine.");
    await settled();

    expect(editor.getHTML().startsWith("<p>Monday at ten is fine.</p><p>")).toBe(true);
    expect(editor.getHTML()).toContain("Ciao, ci vediamo lunedì?");
    expect(engine.getState()).toMatchObject({ phase: "review", note: null });
  });

  it("translates formatted text as markup, keeping the formatting, through the sanitizer", async () => {
    setup('<p>Va <strong>benissimo</strong>, vedi <a href="https://example.com/a">qui</a>.</p>');

    engine.run({ kind: "translate", lang: "en", scope: "own" });

    expect(translate.last().options.format).toBe("html");
    expect(String(translate.last().args[0])).toContain("<strong>benissimo</strong>");
    expect(translate.last().options.onDelta).toBeUndefined();
    translate
      .last()
      .resolve(
        '<p>That is <strong>great</strong>, see <a href="https://example.com/a">here</a>.<img src="x" onerror="alert(1)"><script>alert(2)</script></p>',
      );
    await settled();

    const html = editor.getHTML();
    expect(html).toContain("<strong>great</strong>");
    expect(html).toContain('href="https://example.com/a"');
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("script");
    expect(engine.getState()).toMatchObject({ phase: "review", note: null });

    engine.discard();
    expect(editor.getHTML()).toContain("<strong>benissimo</strong>");
  });
});

describe("writing a message from the user's notes", () => {
  const thread = [{ id: "m1" }, { id: "m2" }] as unknown as DbMessage[];

  it("answers the whole conversation when replying", async () => {
    loadThread = vi.fn(async () => thread);
    writingStyle = vi.fn(async () => "Frasi brevi, tono cordiale.");
    setup(replyQuote(), {
      mode: "reply",
      accountId: "acc-sender",
      thread: { accountId: "acc-thread", threadId: "t-1" },
      subject: "Re: Riunione",
      to: ["mario@example.com"],
      writer: { name: "Federico", email: "io@example.com" },
      hasSignature: true,
    });

    engine.run({ kind: "write", instructions: "digli che va bene" });
    await settled();

    expect(loadThread).toHaveBeenCalledWith("acc-thread", "t-1");
    expect(writingStyle).toHaveBeenCalledWith("acc-sender");
    expect(draft.fn).toHaveBeenCalledTimes(1);
    expect(draft.last().args[0]).toEqual({
      kind: "reply",
      instructions: "digli che va bene",
      thread,
      subject: "Re: Riunione",
      to: ["mario@example.com"],
      cc: undefined,
      writer: { name: "Federico", email: "io@example.com" },
      hasSignature: true,
      styleProfile: "Frasi brevi, tono cordiale.",
    });

    draft.last().options.onDelta?.("Ciao Mario,");
    paint();
    draft.last().resolve("Ciao Mario,\n\nva bene lunedì.\n\nA presto");
    await settled();

    // The draft goes above the quoted message, which stays as it was.
    const html = editor.getHTML();
    expect(html.startsWith("<p>Ciao Mario,</p><p>va bene lunedì.</p><p>A presto")).toBe(true);
    expect(html).toContain("ha scritto:");
    expect(html).toContain("Ciao, ci vediamo lunedì?");
    expect(html.indexOf("A presto")).toBeLessThan(html.indexOf("Il 1/2/2026"));
    expect(engine.getState().phase).toBe("review");
    // The style was there: nothing to work out for next time.
    expect(prepareWritingStyle).not.toHaveBeenCalled();

    engine.discard();
    expect(editor.state.doc.textContent.startsWith("Il 1/2/2026")).toBe(true);
  });

  it("uses the messages the caller already has", async () => {
    setup("", { mode: "replyAll", thread: { accountId: "acc-1", threadId: "t-1" }, messages: thread });

    engine.run({ kind: "write", instructions: "" });
    await settled();

    expect(loadThread).not.toHaveBeenCalled();
    expect(draft.last().args[0]).toMatchObject({ kind: "reply", instructions: "", thread });
  });

  it("uses subject and recipients, and no conversation, for a new message", async () => {
    setup("", {
      mode: "new",
      accountId: "acc-1",
      subject: "Preventivo",
      to: ["cliente@example.com"],
      cc: ["socio@example.com"],
    });

    engine.run({ kind: "write", instructions: "chiedi il preventivo per 10 pezzi" });
    await settled();

    expect(loadThread).not.toHaveBeenCalled();
    expect(draft.last().args[0]).toMatchObject({
      kind: "new",
      instructions: "chiedi il preventivo per 10 pezzi",
      thread: [],
      subject: "Preventivo",
      to: ["cliente@example.com"],
      cc: ["socio@example.com"],
      styleProfile: null,
    });

    draft.last().resolve("Buongiorno,\n\nvorrei un preventivo per 10 pezzi entro [data].");
    await settled();

    expect(editor.getHTML()).toBe("<p>Buongiorno,</p><p>vorrei un preventivo per 10 pezzi entro [data].</p>");
    // No description of the user's style yet: it is prepared for the next draft.
    expect(prepareWritingStyle).toHaveBeenCalledWith("acc-1");
  });

  it("says so when the conversation cannot be read, and reads it again on «Riprova»", async () => {
    loadThread = vi.fn().mockRejectedValueOnce(new Error("db")).mockResolvedValue(thread);
    setup("", { mode: "reply", thread: { accountId: "acc-1", threadId: "t-1" } });

    engine.run({ kind: "write", instructions: "ok" });
    await settled();
    expect(engine.getState()).toMatchObject({ phase: "error", error: THREAD_UNREADABLE_MESSAGE });
    expect(draft.fn).not.toHaveBeenCalled();

    engine.retry();
    await settled();
    expect(loadThread).toHaveBeenCalledTimes(2);
    expect(draft.fn).toHaveBeenCalledTimes(1);
  });

  it("reads the conversation again at every draft: a message may have arrived since the last one", async () => {
    const first = [{ id: "m1" }] as unknown as DbMessage[];
    const second = [{ id: "m1" }, { id: "m2" }] as unknown as DbMessage[];
    loadThread = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(second);
    setup("", { mode: "reply", thread: { accountId: "acc-1", threadId: "t-1" } });

    engine.run({ kind: "write", instructions: "ok" });
    await settled();
    expect((draft.last().args[0] as { thread: DbMessage[] }).thread).toBe(first);
    engine.stop();

    engine.run({ kind: "write", instructions: "ok" });
    await settled();
    expect((draft.last().args[0] as { thread: DbMessage[] }).thread).toBe(second);
    expect(loadThread).toHaveBeenCalledTimes(2);
  });

  it("keeps the conversation it has read for whoever only looks at it, until the editor is settled", async () => {
    setup("", { mode: "reply", thread: { accountId: "acc-1", threadId: "t-1" } });

    await engine.loadThread();
    await engine.loadThread();
    expect(loadThread).toHaveBeenCalledTimes(1);

    // Sent, closed or given another message: the same conversation is read afresh.
    engine.settle();
    await engine.loadThread();
    expect(loadThread).toHaveBeenCalledTimes(2);
  });

  it("writes a reply taken up again from the drafts folder as a reply, without the draft itself", async () => {
    const incoming = { id: "m1", from_address: "mario@example.com" } as unknown as DbMessage;
    const ownDraft = { id: "m2", from_address: "Io@Example.com" } as unknown as DbMessage;
    loadThread = vi.fn(async () => [incoming, ownDraft]);
    // The drafts folder opens every draft as a new message, in its conversation.
    setup("<p>appunti miei</p>", {
      mode: "new",
      thread: { accountId: "acc-1", threadId: "t-1" },
      ownAddresses: ["io@example.com"],
    });
    editor.commands.setContent("");

    engine.run({ kind: "write", instructions: "" });
    await settled();

    expect(draft.last().args[0]).toMatchObject({ kind: "reply", thread: [incoming] });
    expect(await engine.conversation()).toEqual({ kind: "reply", messages: [incoming] });
  });

  it("writes a draft that starts a conversation as a new message", async () => {
    const ownDraft = { id: "m1", from_address: "io@example.com" } as unknown as DbMessage;
    loadThread = vi.fn(async () => [ownDraft]);
    setup("", { mode: "new", thread: { accountId: "acc-1", threadId: "t-1" }, ownAddresses: ["io@example.com"] });

    engine.run({ kind: "write", instructions: "invito a cena" });
    await settled();

    expect(draft.last().args[0]).toMatchObject({ kind: "new", thread: [] });
  });

  it("writes a draft as a new message when its conversation cannot be read", async () => {
    loadThread = vi.fn().mockRejectedValue(new Error("db"));
    setup("", { mode: "new", thread: { accountId: "acc-1", threadId: "t-1" } });

    engine.run({ kind: "write", instructions: "invito a cena" });
    await settled();

    expect(engine.getState().phase).toBe("working");
    expect(draft.last().args[0]).toMatchObject({ kind: "new", thread: [] });
  });

  it("writes at the cursor when the cursor is in the user's text", async () => {
    setup(`<p>Ciao Mario,</p><p></p>${replyQuote()}`, {
      mode: "reply",
      thread: { accountId: "acc-1", threadId: "t-1" },
    });
    editor.commands.setTextSelection(positionOf(editor, "Ciao Mario,") + "Ciao Mario,".length + 2);

    engine.run({ kind: "write", instructions: "conferma" });
    await settled();
    draft.last().resolve("confermo per lunedì.");
    await settled();

    expect(editor.getHTML().startsWith("<p>Ciao Mario,</p><p>confermo per lunedì.</p>")).toBe(true);
  });

  it("starts at the top of an empty reply, whichever blank line the cursor is on", async () => {
    setup(replyQuote(), { mode: "reply", thread: { accountId: "acc-1", threadId: "t-1" } });
    // Between the two blank lines the app leaves above the quoted message.
    editor.commands.setTextSelection(2);
    expect(editor.getHTML().startsWith("<p><br><br></p>")).toBe(true);

    engine.run({ kind: "write", instructions: "conferma" });
    await settled();
    draft.last().resolve("Ciao Mario,\n\nconfermo.");
    await settled();

    expect(editor.getHTML().startsWith("<p>Ciao Mario,</p><p>confermo.<br><br></p>")).toBe(true);
  });

  it("writes above the quoted message even when the cursor is inside it", async () => {
    setup(replyQuote(), { mode: "reply", thread: { accountId: "acc-1", threadId: "t-1" } });
    editor.commands.setTextSelection(positionOf(editor, "Ciao, ci vediamo") + 4);

    engine.run({ kind: "write", instructions: "conferma" });
    await settled();
    draft.last().resolve("Confermo.");
    await settled();

    expect(editor.state.doc.textContent.startsWith("Confermo.Il 1/2/2026")).toBe(true);
    expect(editor.state.doc.textContent).toContain("Ciao, ci vediamo lunedì?");
  });
});

describe("messagesBeforeDraft", () => {
  const message = (id: string, from: string) => ({ id, from_address: from }) as unknown as DbMessage;

  it("leaves out the draft, the user's own last message", () => {
    const thread = [message("m1", "mario@example.com"), message("m2", "io@example.com")];
    expect(messagesBeforeDraft(thread, ["IO@example.com"])).toEqual([thread[0]]);
  });

  it("keeps a conversation whose last message is somebody else's", () => {
    const thread = [message("m1", "io@example.com"), message("m2", "mario@example.com")];
    expect(messagesBeforeDraft(thread, ["io@example.com"])).toEqual(thread);
  });

  it("is empty for a draft on its own, and for no messages", () => {
    expect(messagesBeforeDraft([message("m1", "io@example.com")], ["io@example.com"])).toEqual([]);
    expect(messagesBeforeDraft([], ["io@example.com"])).toEqual([]);
  });
});

describe("a selection dragged over a paragraph boundary", () => {
  function select(from: number, to: number) {
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));
  }

  it("does not glue the next paragraph to the new text when it ends at the very start of it", async () => {
    setup("<p>Prima frase da cambiare.</p><p>Seconda frase.</p>");
    select(positionOf(editor, "Prima"), positionOf(editor, "Seconda"));

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    expect(rewrite.last().args[0]).toBe("Prima frase da cambiare.");
    rewrite.last().options.onDelta?.("Frase");
    paint();
    expect(editor.getHTML()).toBe("<p>Frase</p><p>Seconda frase.</p>");
    rewrite.last().resolve("Frase nuova.");
    await settled();

    expect(editor.getHTML()).toBe("<p>Frase nuova.</p><p>Seconda frase.</p>");
    engine.discard();
    expect(editor.getHTML()).toBe("<p>Prima frase da cambiare.</p><p>Seconda frase.</p>");
  });

  it("does not glue the paragraph before to the new text when it starts at the very end of it", async () => {
    setup("<p>Prima frase.</p><p>Seconda frase da cambiare.</p>");
    const second = positionOf(editor, "Seconda");
    select(second - 2, second + "Seconda frase da cambiare.".length);

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    expect(rewrite.last().args[0]).toBe("Seconda frase da cambiare.");
    rewrite.last().resolve("Frase nuova.");
    await settled();

    expect(editor.getHTML()).toBe("<p>Prima frase.</p><p>Frase nuova.</p>");
  });

  it("leaves the blank ends of a selection out of what is rewritten", async () => {
    setup("<p>uno due tre quattro</p>");
    const due = positionOf(editor, "due");
    select(due - 1, due + "due tre ".length);

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    expect(rewrite.last().args[0]).toBe("due tre");
    rewrite.last().resolve("DUE");
    await settled();

    expect(editor.getHTML()).toBe("<p>uno DUE quattro</p>");
  });
});

describe("lists", () => {
  // The editor keeps an empty paragraph under a list that ends the message.
  const LIST = "<ul><li><p>comprare il pane</p></li><li><p>chiamare mario</p></li><li><p>pagare la bolletta</p></li><li><p>scrivere ad anna</p></li></ul>";

  it("rewrites some items of a list as items of the same list", async () => {
    setup(`<p>Da fare:</p>${LIST}<p>Grazie</p>`);
    selectText(editor, "chiamare mario", "pagare la bolletta");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    expect(rewrite.last().args[0]).toBe("- chiamare mario\n- pagare la bolletta");

    // One item is still an item while the second one arrives.
    rewrite.last().options.onDelta?.("- Chiamare Mario");
    paint();
    expect(editor.getHTML()).toBe(
      "<p>Da fare:</p><ul><li><p>comprare il pane</p></li><li><p>Chiamare Mario</p></li><li><p>scrivere ad anna</p></li></ul><p>Grazie</p>",
    );
    rewrite.last().options.onDelta?.("\n- Pagare la bolletta");
    paint();
    rewrite.last().resolve("- Chiamare Mario\n- Pagare la bolletta");
    await settled();

    expect(editor.getHTML()).toBe(
      "<p>Da fare:</p><ul><li><p>comprare il pane</p></li><li><p>Chiamare Mario</p></li><li><p>Pagare la bolletta</p></li><li><p>scrivere ad anna</p></li></ul><p>Grazie</p>",
    );
    // A list is not formatting a rewrite loses.
    expect(engine.getState().note).toBeNull();

    engine.discard();
    expect(editor.getHTML()).toBe(`<p>Da fare:</p>${LIST}<p>Grazie</p>`);
  });

  it("takes whole items when the selection starts and ends in the middle of two of them", async () => {
    setup(LIST);
    const from = positionOf(editor, "mario");
    const to = positionOf(editor, "la bolletta");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));

    engine.run({ kind: "rewrite", action: "shorten", scope: "selection" });
    expect(rewrite.last().args[0]).toBe("- chiamare mario\n- pagare la bolletta");
    rewrite.last().resolve("- Mario\n- Bolletta");
    await settled();

    expect(editor.getHTML()).toBe(
      "<ul><li><p>comprare il pane</p></li><li><p>Mario</p></li><li><p>Bolletta</p></li><li><p>scrivere ad anna</p></li></ul><p></p>",
    );
  });

  it("keeps a message that is only a list one list", async () => {
    setup(LIST);

    engine.run({ kind: "rewrite", action: "proofread", scope: "own" });
    expect(rewrite.last().args[0]).toBe(
      "- comprare il pane\n- chiamare mario\n- pagare la bolletta\n- scrivere ad anna",
    );
    rewrite.last().resolve("- Comprare il pane\n- Chiamare Mario\n- Pagare la bolletta\n- Scrivere ad Anna");
    await settled();

    expect(editor.getHTML()).toBe(
      "<ul><li><p>Comprare il pane</p></li><li><p>Chiamare Mario</p></li><li><p>Pagare la bolletta</p></li><li><p>Scrivere ad Anna</p></li></ul><p></p>",
    );
  });

  it("keeps a whole list between paragraphs a list of the same kind", async () => {
    setup("<p>Ecco i passi:</p><ol><li><p>apri il file</p></li><li><p>salva</p></li></ol><p>fatto</p>");

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });
    expect(rewrite.last().args[0]).toBe("Ecco i passi:\n\n1. apri il file\n2. salva\n\nfatto");
    rewrite.last().resolve("Ecco i passi:\n\n1. Apri il file\n2. Salva\n\nFatto.");
    await settled();

    expect(editor.getHTML()).toBe(
      "<p>Ecco i passi:</p><ol><li><p>Apri il file</p></li><li><p>Salva</p></li></ol><p>Fatto.</p>",
    );
  });

  it("gives a numbered item its own number, and keeps the list numbered", async () => {
    setup("<ol><li><p>apri il file</p></li><li><p>scrivi il testo</p></li><li><p>salva tutto</p></li></ol>");
    selectText(editor, "scrivi il testo", "salva tutto");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    expect(rewrite.last().args[0]).toBe("2. scrivi il testo\n3. salva tutto");
    rewrite.last().resolve("2. Scrivi il testo\n3. Salva tutto");
    await settled();

    expect(editor.getHTML()).toBe(
      "<ol><li><p>apri il file</p></li><li><p>Scrivi il testo</p></li><li><p>Salva tutto</p></li></ol><p></p>",
    );
  });

  it("translates items of a numbered list as a list, and puts them back in it", async () => {
    setup("<ol><li><p>apri il file</p></li><li><p>scrivi il testo</p></li><li><p>salva tutto</p></li></ol>");
    selectText(editor, "scrivi il testo", "salva tutto");

    engine.run({ kind: "translate", lang: "en", scope: "selection" });
    expect(translate.last().args[0]).toBe('<ol start="2"><li><p>scrivi il testo</p></li><li><p>salva tutto</p></li></ol>');
    expect(translate.last().options.format).toBe("html");
    translate.last().resolve('<ol start="2"><li><p>write the text</p></li><li><p>save everything</p></li></ol>');
    await settled();

    expect(editor.getHTML()).toBe(
      "<ol><li><p>apri il file</p></li><li><p>write the text</p></li><li><p>save everything</p></li></ol><p></p>",
    );
    engine.discard();
    expect(editor.getHTML()).toBe(
      "<ol><li><p>apri il file</p></li><li><p>scrivi il testo</p></li><li><p>salva tutto</p></li></ol><p></p>",
    );
  });

  it("keeps the one item selected together with the paragraph after the list an item of that list", async () => {
    setup("<ul><li><p>primo punto</p></li><li><p>secondo punto</p></li></ul><p>Fammi sapere cosa ne pensi tu.</p>");
    const from = positionOf(editor, "secondo");
    const to = positionOf(editor, "sapere") + "sapere".length;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    expect(rewrite.last().args[0]).toBe("- secondo punto\n\nFammi sapere");
    rewrite.last().resolve("- Secondo punto\n\nDimmi");
    await settled();

    expect(editor.getHTML()).toBe(
      "<ul><li><p>primo punto</p></li><li><p>Secondo punto</p></li></ul><p>Dimmi cosa ne pensi tu.</p>",
    );
  });

  it("says that the formatting was lost when a list inside a list is rewritten", async () => {
    setup(
      "<ul><li><p>padre uno</p><ul><li><p>figlio a</p></li><li><p>figlio b</p></li></ul></li><li><p>padre due</p></li></ul>",
    );

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });
    rewrite.last().resolve("- Padre uno\n- Figlio a\n- Figlio b\n- Padre due");
    await settled();

    // Plain text has one level of list: the user is told.
    expect(engine.getState()).toMatchObject({ phase: "review", note: FORMATTING_LOST_NOTE });
  });

  it("rewrites a single item, selected whole, as text of that item", async () => {
    setup(LIST);
    selectText(editor, "chiamare mario");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    expect(rewrite.last().args[0]).toBe("chiamare mario");
    rewrite.last().resolve("telefonare a Mario");
    await settled();

    expect(editor.getHTML()).toBe(`${LIST.replace("chiamare mario", "telefonare a Mario")}<p></p>`);
  });
});

describe("an image in the text", () => {
  const IMAGE = '<img src="https://example.com/foto.png">';

  it("is given to the model as a token and put back where the model leaves it", async () => {
    setup(`<p>Guarda la foto ${IMAGE} che ti ho mandato ieri.</p>`);

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });
    expect(rewrite.last().args[0]).toBe("Guarda la foto [img-1] che ti ho mandato ieri.");
    rewrite.last().options.onDelta?.("Ecco la foto [img-1] di");
    paint();
    expect(editor.getHTML()).toContain("Ecco la foto <img");
    rewrite.last().resolve("Ecco la foto [img-1] di ieri.");
    await settled();

    const html = editor.getHTML();
    expect(html).toContain('src="https://example.com/foto.png"');
    expect(editor.state.doc.textContent).toBe("Ecco la foto  di ieri.");
    expect(html).not.toContain("[img-1]");
    // Nothing was lost: there is nothing to say.
    expect(engine.getState()).toMatchObject({ phase: "review", note: null });
  });

  it("says that an image was taken away when the model drops it, and «Annulla» brings it back", async () => {
    setup(`<p>Guarda la foto ${IMAGE} che ti ho mandato ieri.</p>`);
    const original = editor.getJSON();

    engine.run({ kind: "rewrite", action: "shorten", scope: "own" });
    rewrite.last().resolve("Guarda la foto di ieri.");
    await settled();

    expect(editor.getHTML()).not.toContain("<img");
    expect(engine.getState()).toMatchObject({ phase: "review", note: IMAGE_LOST_NOTE });

    engine.discard();
    expect(editor.getJSON()).toEqual(original);
  });

  it("is not text to work on when it is all there is", () => {
    setup(`<p>${IMAGE}</p>`);

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });

    expect(rewrite.fn).not.toHaveBeenCalled();
    expect(engine.getState()).toMatchObject({ phase: "error", error: NO_TEXT_MESSAGE });
  });
});

describe("undo and redo around a job", () => {
  /** "uno", then " due tre" typed and taken back: one step to redo. */
  function typedAndUndone() {
    setup("<p>uno testo mio</p>");
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, " due tre");
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>uno testo mio</p>");
  }

  it("leaves the user's redo as it was when a job is stopped half-way", () => {
    typedAndUndone();

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });
    rewrite.last().options.onDelta?.("UNO testo");
    paint();
    rewrite.last().options.onDelta?.(" a metà");
    paint();
    engine.stop();
    expect(editor.getHTML()).toBe("<p>uno testo mio</p>");

    // Redo is the user's own step, not the half-written text.
    editor.commands.redo();
    expect(editor.getHTML()).toBe("<p>uno testo mio due tre</p>");
    expect(aiWritingKey.getState(editor.state)).toBeNull();
  });

  it("leaves the user's redo as it was when a job fails", async () => {
    typedAndUndone();

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });
    rewrite.last().options.onDelta?.("UNO testo a metà");
    paint();
    rewrite.last().reject(new AiError("NETWORK_ERROR"));
    await settled();
    expect(engine.getState().phase).toBe("error");
    engine.keep();

    editor.commands.redo();
    expect(editor.getHTML()).toBe("<p>uno testo mio due tre</p>");
  });

  it("never offers the half-written text to redo after a job is stopped", () => {
    setup("<p>uno testo mio</p>");

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });
    rewrite.last().options.onDelta?.("UNO testo a metà");
    paint();
    engine.stop();

    expect(editor.can().redo()).toBe(false);
    editor.commands.redo();
    expect(editor.getHTML()).toBe("<p>uno testo mio</p>");
  });

  it("still undoes what the user typed before a job that was stopped", () => {
    setup("<p>uno</p>");
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, " due tre");

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });
    rewrite.last().options.onDelta?.("UNO DUE");
    paint();
    engine.stop();
    expect(editor.getHTML()).toBe("<p>uno due tre</p>");

    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>uno</p>");
  });

  it("undoes the finished text in one step, then what the user typed before it", async () => {
    setup("<p>uno</p>");
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, " due tre");

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });
    rewrite.last().options.onDelta?.("UNO");
    paint();
    rewrite.last().options.onDelta?.(" DUE");
    paint();
    rewrite.last().resolve("UNO DUE TRE");
    await settled();
    engine.keep();
    expect(editor.getHTML()).toBe("<p>UNO DUE TRE</p>");

    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>uno due tre</p>");
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>uno</p>");
    editor.commands.redo();
    editor.commands.redo();
    expect(editor.getHTML()).toBe("<p>UNO DUE TRE</p>");
  });

  /** " due tre" typed after "uno", then a job on "uno due tre" while the user writes before it and in the next paragraph. */
  function writingElsewhereMeanwhile() {
    setup("<p>ecco uno</p><p>coda</p>");
    editor.commands.insertContentAt(positionOf(editor, "uno") + 3, " due tre");
    selectText(editor, "uno due tre");
    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().options.onDelta?.("UNO");
    paint();
    editor.commands.insertContentAt(positionOf(editor, "coda"), "in ");
    rewrite.last().options.onDelta?.(" DUE");
    paint();
    editor.commands.insertContentAt(1, "e ");
    expect(editor.getHTML()).toBe("<p>e ecco UNO DUE</p><p>in coda</p>");
  }

  it("keeps every step of the user's undo when a job is stopped after they wrote elsewhere meanwhile", () => {
    writingElsewhereMeanwhile();

    engine.stop();
    expect(editor.getHTML()).toBe("<p>e ecco uno due tre</p><p>in coda</p>");
    expect(editor.can().redo()).toBe(false);

    // What was written during the job, then what was written in that text before it.
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>ecco uno due tre</p><p>in coda</p>");
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>ecco uno due tre</p><p>coda</p>");
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>ecco uno</p><p>coda</p>");
    editor.commands.redo();
    expect(editor.getHTML()).toBe("<p>ecco uno due tre</p><p>coda</p>");
  });

  it("keeps every step of the user's undo under the finished text when they wrote elsewhere meanwhile", async () => {
    writingElsewhereMeanwhile();

    rewrite.last().resolve("UNO DUE TRE");
    await settled();
    expect(editor.getHTML()).toBe("<p>e ecco UNO DUE TRE</p><p>in coda</p>");

    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>e ecco uno due tre</p><p>in coda</p>");
    editor.commands.undo();
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>ecco uno due tre</p><p>coda</p>");
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>ecco uno</p><p>coda</p>");
  });

  it("keeps the user's undo when a job fails after they wrote elsewhere meanwhile", async () => {
    writingElsewhereMeanwhile();

    rewrite.last().reject(new AiError("NETWORK_ERROR"));
    await settled();
    expect(engine.getState().phase).toBe("error");
    expect(editor.getHTML()).toBe("<p>e ecco uno due tre</p><p>in coda</p>");
    engine.keep();

    editor.commands.undo();
    editor.commands.undo();
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>ecco uno</p><p>coda</p>");
  });

  it("puts the original back all the same when the user took a step back elsewhere while the text arrived", () => {
    setup("<p>uno due tre</p><p>coda</p>");
    editor.commands.insertContentAt(positionOf(editor, "coda"), "in ");
    selectText(editor, "uno due tre");
    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().options.onDelta?.("UNO");
    paint();
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>UNO</p><p>coda</p>");

    engine.stop();

    expect(editor.getHTML()).toBe("<p>uno due tre</p><p>coda</p>");
    editor.commands.redo();
    expect(editor.getHTML()).toBe("<p>uno due tre</p><p>in coda</p>");
  });

  it("takes the finished text back with «Annulla» as an undo: redo brings it back, without the AI's bar", async () => {
    setup("<p>uno testo mio</p>");

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });
    rewrite.last().options.onDelta?.("UNO");
    paint();
    rewrite.last().resolve("UNO TESTO MIO");
    await settled();
    engine.discard();
    expect(editor.getHTML()).toBe("<p>uno testo mio</p>");
    expect(engine.getState().phase).toBe("idle");

    // An «Annulla» (or an Escape) pressed by mistake is not the end of the text.
    editor.commands.redo();
    expect(editor.getHTML()).toBe("<p>UNO TESTO MIO</p>");
    expect(aiWritingKey.getState(editor.state)).toBeNull();
    expect(engine.getState().phase).toBe("idle");
    // And it is still one step.
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>uno testo mio</p>");
  });

  it("does the job again with «Riprova» from the original, and leaves one step to undo", async () => {
    setup("<p>uno</p>");
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, " due tre");

    engine.run({ kind: "rewrite", action: "improve", scope: "own" });
    rewrite.last().resolve("PRIMA VERSIONE");
    await settled();
    engine.retry();
    expect(rewrite.last().args[0]).toBe("uno due tre");
    rewrite.last().options.onDelta?.("SECONDA");
    paint();
    rewrite.last().resolve("SECONDA VERSIONE");
    await settled();
    expect(editor.getHTML()).toBe("<p>SECONDA VERSIONE</p>");

    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>uno due tre</p>");
    editor.commands.undo();
    expect(editor.getHTML()).toBe("<p>uno</p>");
  });
});

describe("a quoted message without the app's own block", () => {
  it("is still left alone, told by its first line", async () => {
    setup(`<p>ciao mario</p>${flatReplyQuote()}`);

    engine.run({ kind: "rewrite", action: "proofread", scope: "own" });
    expect(rewrite.last().args[0]).toBe("ciao mario");
    rewrite.last().resolve("Ciao Mario");
    await settled();

    expect(editor.getHTML()).toBe(`<p>Ciao Mario</p>${flatReplyQuote()}`);
  });
});

// `useEditor` can hand out an editor that was destroyed (see liveEditor.ts),
// and destroys the editor a moment after its component is gone: the engine
// may be built on one, and may be asked to do something after it.
describe("an editor that was destroyed", () => {
  it("can be given to a new engine, which then does nothing", () => {
    editor = createTestEditor("<p>uno due tre</p>");
    editor.destroy();

    expect(() => {
      engine = new AiWritingEngine(editor, {
        getContext: () => ({ mode: "new", accountId: "acc-1", thread: null }),
        services: { rewrite: rewrite.fn } as unknown as AiWritingServices,
      });
    }).not.toThrow();

    expect(() => {
      engine.run({ kind: "rewrite", action: "improve", scope: "own" });
      engine.settle();
      engine.destroy();
    }).not.toThrow();
    expect(rewrite.fn).not.toHaveBeenCalled();
    expect(engine.getState().phase).toBe("idle");
  });

  it.each(["stop", "keep", "discard", "retry", "settle"] as const)(
    "drops the job that was writing when %s is asked of it",
    async (method) => {
      setup("<p>uno due tre</p>");
      const states: string[] = [];
      engine.subscribe(() => states.push(engine.getState().phase));
      engine.run({ kind: "rewrite", action: "improve", scope: "own" });
      const call = rewrite.last();
      editor.destroy();

      expect(() => engine[method]()).not.toThrow();

      expect(call.options.signal?.aborted).toBe(true);
      expect(engine.getState().phase).toBe("idle");
      expect(states[states.length - 1]).toBe("idle");
      // The answer that arrives afterwards is for nobody.
      call.resolve("TESTO ARRIVATO TARDI");
      await settled();
      expect(engine.getState().phase).toBe("idle");
      expect(rewrite.fn).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["keep", "discard", "retry", "settle"] as const)(
    "forgets the text waiting to be kept when %s is asked of it",
    async (method) => {
      setup("<p>uno due tre</p>");
      engine.run({ kind: "rewrite", action: "improve", scope: "own" });
      rewrite.last().resolve("UNO DUE TRE");
      await settled();
      expect(engine.getState().phase).toBe("review");
      editor.destroy();

      expect(() => engine[method]()).not.toThrow();

      expect(engine.getState().phase).toBe("idle");
      expect(rewrite.fn).toHaveBeenCalledTimes(1);
    },
  );
});
