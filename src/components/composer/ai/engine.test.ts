import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiError } from "@/services/ai/errors";
import type { DbMessage } from "@/services/db/messages";
import { aiWritingKey, isAiWritingTransaction } from "./aiWritingExtension";
import {
  AiWritingEngine,
  FORMATTING_LOST_NOTE,
  NO_TEXT_MESSAGE,
  THREAD_UNREADABLE_MESSAGE,
  type AiWritingContext,
  type AiWritingServices,
} from "./engine";
import { createTestEditor, forwardQuote, positionOf, replyQuote, selectText } from "./testEditor";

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

  it("does not let the document change by other hands while the text arrives", () => {
    setup("<p>uno due tre quattro</p>");
    selectText(editor, "due tre");

    engine.run({ kind: "rewrite", action: "improve", scope: "selection" });
    rewrite.last().options.onDelta?.("DUE");
    paint();
    editor.commands.insertContentAt(1, "intruso ");
    editor.commands.setContent("<p>altro</p>");

    expect(editor.getHTML()).toBe("<p>uno DUE quattro</p>");
    expect(updates).toEqual([]);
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
    const quotedBefore = editor.getHTML().slice(editor.getHTML().indexOf("<p>Il 1/2/2026"));

    engine.run({ kind: "rewrite", action: "proofread", scope: "own" });

    expect(rewrite.last().args[0]).toBe("ciao mario\n\nva bene lunedi");
    rewrite.last().options.onDelta?.("Ciao Mario,");
    paint();
    rewrite.last().resolve("Ciao Mario,\n\nva bene lunedì.");
    await settled();

    const html = editor.getHTML();
    expect(html.startsWith("<p>Ciao Mario,</p><p>va bene lunedì.</p>")).toBe(true);
    expect(html.slice(html.indexOf("<p>Il 1/2/2026"))).toBe(quotedBefore);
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

  it("loads a conversation once, and again only after a failed load", async () => {
    loadThread = vi.fn().mockRejectedValueOnce(new Error("db")).mockResolvedValue(thread);
    setup("", { mode: "reply", thread: { accountId: "acc-1", threadId: "t-1" } });

    engine.run({ kind: "write", instructions: "ok" });
    await settled();
    expect(engine.getState()).toMatchObject({ phase: "error", error: THREAD_UNREADABLE_MESSAGE });
    expect(draft.fn).not.toHaveBeenCalled();

    engine.retry();
    await settled();
    expect(draft.fn).toHaveBeenCalledTimes(1);
    engine.stop();
    engine.run({ kind: "write", instructions: "ok" });
    await settled();

    expect(loadThread).toHaveBeenCalledTimes(2);
    expect(draft.fn).toHaveBeenCalledTimes(2);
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
