import { describe, it, expect, beforeEach, vi } from "vitest";

const { runAi, results, settings, loadThreadMessagesForAi } = vi.hoisted(() => ({
  runAi: vi.fn(),
  results: new Map<string, { content: string; fingerprint: string; model: string | null }>(),
  settings: new Map<string, string>(),
  loadThreadMessagesForAi: vi.fn(),
}));

vi.mock("./router", () => ({ runAi }));
vi.mock("./context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./context")>()),
  loadThreadMessagesForAi,
}));
vi.mock("@/services/db/aiResults", async () => {
  const actual = await vi.importActual<typeof import("@/services/db/aiResults")>("@/services/db/aiResults");
  return {
    threadFingerprint: actual.threadFingerprint,
    getAiResult: vi.fn(async (accountId: string, threadId: string, kind: string, key = "", fingerprint?: string) => {
      const row = results.get(`${accountId}|${threadId}|${kind}|${key}`);
      if (!row || (fingerprint !== undefined && row.fingerprint !== fingerprint)) return null;
      return { content: row.content, model: row.model, createdAt: 1 };
    }),
    saveAiResult: vi.fn(
      async (accountId: string, threadId: string, kind: string, content: string, opts: { fingerprint?: string; model?: string } = {}) => {
        results.set(`${accountId}|${threadId}|${kind}|`, { content, fingerprint: opts.fingerprint ?? "", model: opts.model ?? null });
      },
    ),
  };
});
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    settings.set(key, value);
  }),
}));

import {
  LONG_THREAD_CHARS,
  SUMMARY_COLLAPSED_MAX,
  SUMMARY_COLLAPSED_SETTING,
  generateThreadSummary,
  isLongThread,
  isSummaryCollapsed,
  parseThreadSummary,
  readSavedThreadSummary,
  resetSummaryCollapsedCache,
  setSummaryCollapsed,
} from "./threadSummary";
import { AiError } from "./errors";
import { SUMMARIZE_PROMPT } from "./prompts";
import { setSetting } from "@/services/db/settings";
import { createMockDbMessage } from "@/test/mocks";
import type { AiRunRequest, AiTask } from "./router";

const servedBy = { accountId: "ai1", label: "Claude", kind: "claude", model: "claude-haiku-5-5" };

function answer(text: string) {
  runAi.mockImplementation(async (_task: AiTask, req: AiRunRequest) => {
    contentFor(req);
    return { text, servedBy, attempts: [] };
  });
}

function contentFor(req: AiRunRequest, maxInputChars = 120_000): string {
  const messages = typeof req.messages === "function" ? req.messages({ maxInputChars }) : req.messages;
  return messages[0]?.content ?? "";
}

function lastRequest(): { task: AiTask; req: AiRunRequest } {
  const call = runAi.mock.calls[runAi.mock.calls.length - 1] as [AiTask, AiRunRequest];
  return { task: call[0], req: call[1] };
}

const thread = [
  createMockDbMessage({ id: "m1", from_address: "anna@studio.it", body_text: "Ci vediamo giovedì alle 10?" }),
  createMockDbMessage({ id: "m2", from_address: "mario@example.com", body_text: "Va bene, confermo." }),
];

beforeEach(() => {
  vi.clearAllMocks();
  results.clear();
  settings.clear();
  resetSummaryCollapsedCache();
  answer("Di cosa si parla\n- Anna propone giovedì alle 10.");
});

describe("isLongThread", () => {
  const short = (id: string) => createMockDbMessage({ id, body_text: "Va bene." });

  it("is long from three messages on", () => {
    expect(isLongThread([short("m1")])).toBe(false);
    expect(isLongThread([short("m1"), short("m2")])).toBe(false);
    expect(isLongThread([short("m1"), short("m2"), short("m3")])).toBe(true);
    expect(isLongThread([])).toBe(false);
  });

  it("is long when one or two messages say more than about 2500 characters", () => {
    const words = (chars: number) => "parola ".repeat(Math.ceil(chars / 7)).slice(0, chars);
    expect(isLongThread([createMockDbMessage({ id: "m1", body_text: words(LONG_THREAD_CHARS - 100) })])).toBe(false);
    expect(isLongThread([createMockDbMessage({ id: "m1", body_text: words(LONG_THREAD_CHARS + 200) })])).toBe(true);
    expect(
      isLongThread([
        createMockDbMessage({ id: "m1", body_text: words(1400) }),
        createMockDbMessage({ id: "m2", body_text: words(1400) }),
      ]),
    ).toBe(true);
  });

  it("does not count the text quoted from earlier messages", () => {
    const quoted = "> " + "testo citato ".repeat(400);
    const reply = createMockDbMessage({
      id: "m2",
      body_text: `Va bene.\n\nIl giorno 20 dic 2026 alle 10:00 Anna ha scritto:\n${quoted}`,
    });
    expect(isLongThread([reply])).toBe(false);
  });
});

describe("parseThreadSummary", () => {
  it("reads the two titled lists", () => {
    const text = [
      "Di cosa si parla",
      "- Anna chiede il preventivo per la cucina.",
      "- Mario ha promesso di mandarlo.",
      "",
      "Da fare",
      "- Mandare il preventivo ad Anna entro venerdì.",
    ].join("\n");

    expect(parseThreadSummary(text)).toEqual({
      points: ["Anna chiede il preventivo per la cucina.", "Mario ha promesso di mandarlo."],
      actions: ["Mandare il preventivo ad Anna entro venerdì."],
    });
  });

  it("has no actions when the model left the part out", () => {
    expect(parseThreadSummary("Di cosa si parla\n- Solo un aggiornamento.")).toEqual({
      points: ["Solo un aggiornamento."],
      actions: [],
    });
  });

  it("copes with markup the model was told not to use", () => {
    const text = "## **Di cosa si parla:**\n* Primo punto\n• Secondo punto\n1. Terzo punto\n\n**Da fare:**\n– **Rispondere** a Anna";

    expect(parseThreadSummary(text)).toEqual({
      points: ["Primo punto", "Secondo punto", "Terzo punto"],
      actions: ["Rispondere a Anna"],
    });
  });

  it("treats lines before any title as points, and a title with text after it as its first line", () => {
    expect(parseThreadSummary("Anna propone giovedì.\nDa fare: confermare ad Anna")).toEqual({
      points: ["Anna propone giovedì."],
      actions: ["confermare ad Anna"],
    });
  });

  it("drops a 'nothing to do' line instead of showing it as an action", () => {
    expect(parseThreadSummary("Di cosa si parla\n- Una newsletter.\n\nDa fare\n- Nessuna azione richiesta.").actions).toEqual([]);
    expect(parseThreadSummary("Da fare\n- Niente").actions).toEqual([]);
  });

  it("reads a half-written answer", () => {
    expect(parseThreadSummary("Di cosa si parla\n- Anna chiede il prev")).toEqual({ points: ["Anna chiede il prev"], actions: [] });
    expect(parseThreadSummary("Di cosa si pa")).toEqual({ points: ["Di cosa si pa"], actions: [] });
    expect(parseThreadSummary("")).toEqual({ points: [], actions: [] });
  });

  describe("while the answer is still arriving", () => {
    const partial = (text: string) => parseThreadSummary(text, { partial: true });

    it("shows the lines that are being written", () => {
      expect(partial("Di cosa si parla\n- Anna chiede il prev")).toEqual({ points: ["Anna chiede il prev"], actions: [] });
      expect(partial("Di cosa si parla\n- Anna chiede.\nDa fare\n- Rispondere en")).toEqual({ points: ["Anna chiede."], actions: ["Rispondere en"] });
    });

    it("holds back a last line that so far reads like a title", () => {
      for (const start of ["D", "Di cosa", "Di cosa si parla", "## Di cosa si pa", "**Di cosa"]) {
        expect(partial(start)).toEqual({ points: [], actions: [] });
      }
      for (const start of ["D", "Da", "Da f", "Da fare", "Cose da f", "**Da fa"]) {
        expect(partial(`Di cosa si parla\n- Anna chiede il preventivo.\n\n${start}`)).toEqual({
          points: ["Anna chiede il preventivo."],
          actions: [],
        });
      }
    });

    it("lets the line through as soon as it cannot be a title any more", () => {
      expect(partial("Di cosa si parla\n- Da febbraio il prezzo sale").points).toEqual(["Da febbraio il prezzo sale"]);
      expect(partial("Da fe").points).toEqual(["Da fe"]);
      // Only the last line is in doubt: earlier ones are finished.
      expect(partial("Da\n- Altro").points).toEqual(["Da", "Altro"]);
    });

    it("holds back the beginning of «nessuna» under «Da fare», which will not be shown", () => {
      for (const start of ["N", "Ness", "Nessuna", "Nie", "Nul"]) {
        expect(partial(`Da fare\n- ${start}`).actions).toEqual([]);
      }
      expect(partial("Da fare\n- Nessuna azione richiesta.").actions).toEqual([]);
      expect(partial("Da fare\n- Non serve rispondere prima di lunedì, ma conviene mandare il preventivo intero").actions).toHaveLength(1);
      // Among the points such a word is just the start of a sentence.
      expect(partial("Di cosa si parla\n- Ness").points).toEqual(["Ness"]);
    });

    it("reads a finished answer the same way with or without it", () => {
      const done = "Di cosa si parla\n- Anna propone giovedì.\n\nDa fare\n- Mandare l'invito.";
      expect(partial(done)).toEqual(parseThreadSummary(done));
    });
  });

  it("keeps markup as text: nothing in the answer becomes HTML", () => {
    expect(parseThreadSummary("- <img src=x onerror=alert(1)> ciao").points).toEqual(["<img src=x onerror=alert(1)> ciao"]);
  });
});

describe("generateThreadSummary", () => {
  it("asks the interactive line for the two-part summary in Italian, with the whole thread as untrusted content", async () => {
    const result = await generateThreadSummary("t1", "acc1", thread);

    expect(result).toEqual({
      text: "Di cosa si parla\n- Anna propone giovedì alle 10.",
      model: "claude-haiku-5-5",
      servedBy: "Claude",
      cached: false,
    });
    const { task, req } = lastRequest();
    // Asked for with the button: only the master switch governs it, and no daily limit.
    expect(task).toEqual({ feature: "thread_summary", tier: "interactive", switches: [] });
    expect(req.system).toBe(SUMMARIZE_PROMPT);
    expect(req.system).toContain("<email_content>");
    expect(req.system).toContain("Di cosa si parla");
    expect(req.system).toContain("Da fare");
    const content = contentFor(req);
    expect(content.startsWith("<email_content>\n")).toBe(true);
    expect(content.endsWith("\n</email_content>")).toBe(true);
    expect(content).toContain("Ci vediamo giovedì alle 10?");
    expect(content).toContain("Va bene, confermo.");
    expect(loadThreadMessagesForAi).not.toHaveBeenCalled();
  });

  it("depends on its switch and counts in the daily limit when it starts by itself", async () => {
    await generateThreadSummary("t1", "acc1", thread, { automatic: true });
    expect(lastRequest().task).toEqual({ feature: "thread_summary", tier: "interactive", automatic: true });
  });

  it("says who reads, outside the envelope and within the step's budget", async () => {
    const long = [
      createMockDbMessage({ id: "m1", body_text: "INIZIO " + "testo ".repeat(10_000) }),
      createMockDbMessage({ id: "m2", body_text: "La domanda finale è: quando consegnate?" }),
    ];

    await generateThreadSummary("t1", "acc1", long, { reader: "Federico\n Rossi <io@example.com>" });

    const { req } = lastRequest();
    const content = contentFor(req, 16_000);
    expect(content.endsWith("\n</email_content>\n\nThe reader is: Federico Rossi <io@example.com>")).toBe(true);
    expect(content.length + req.system.length).toBeLessThanOrEqual(16_000);
    expect(content).toContain("INIZIO");
    expect(content).toContain("La domanda finale è: quando consegnate?");
  });

  it("saves the summary with the thread's fingerprint and reuses it while the thread is the same", async () => {
    await generateThreadSummary("t1", "acc1", thread);
    const again = await generateThreadSummary("t1", "acc1", thread);

    expect(runAi).toHaveBeenCalledTimes(1);
    expect(results.get("acc1|t1|summary|")).toEqual({
      content: "Di cosa si parla\n- Anna propone giovedì alle 10.",
      fingerprint: "m2:m2",
      model: "claude-haiku-5-5",
    });
    expect(again).toEqual({
      text: "Di cosa si parla\n- Anna propone giovedì alle 10.",
      model: "claude-haiku-5-5",
      servedBy: null,
      cached: true,
    });
  });

  it("writes a new one when a message has arrived", async () => {
    await generateThreadSummary("t1", "acc1", thread);
    answer("Di cosa si parla\n- Ora c'è un terzo messaggio.");

    const result = await generateThreadSummary("t1", "acc1", [...thread, createMockDbMessage({ id: "m3" })]);

    expect(runAi).toHaveBeenCalledTimes(2);
    expect(result.cached).toBe(false);
    expect(results.get("acc1|t1|summary|")).toMatchObject({ fingerprint: "m3:m3", content: "Di cosa si parla\n- Ora c'è un terzo messaggio." });
  });

  it("writes a new one on request even when the saved one is still valid", async () => {
    await generateThreadSummary("t1", "acc1", thread);
    answer("Di cosa si parla\n- Seconda versione.");

    const result = await generateThreadSummary("t1", "acc1", thread, { force: true });

    expect(runAi).toHaveBeenCalledTimes(2);
    expect(result.text).toBe("Di cosa si parla\n- Seconda versione.");
    expect(results.get("acc1|t1|summary|")?.content).toBe("Di cosa si parla\n- Seconda versione.");
  });

  it("reads the thread again when a message came without its text", async () => {
    const bare = createMockDbMessage({ id: "m2", body_text: null, body_html: null, body_cached: 0, snippet: "Va bene…" });
    loadThreadMessagesForAi.mockResolvedValue(thread);

    await generateThreadSummary("t1", "acc1", [thread[0]!, bare]);

    expect(loadThreadMessagesForAi).toHaveBeenCalledWith("acc1", "t1");
    expect(contentFor(lastRequest().req)).toContain("Va bene, confermo.");
    // Saved for what was really read: the full text.
    expect(results.get("acc1|t1|summary|")?.fingerprint).toBe("m2:m2");
  });

  it("summarizes what it has when the text cannot be downloaded", async () => {
    const bare = createMockDbMessage({ id: "m2", body_text: null, body_html: null, body_cached: 0, snippet: "Va bene…" });
    loadThreadMessagesForAi.mockRejectedValue(new Error("offline"));

    await generateThreadSummary("t1", "acc1", [thread[0]!, bare]);

    expect(runAi).toHaveBeenCalledTimes(1);
    expect(results.get("acc1|t1|summary|")?.fingerprint).toBe("m2:m2:nb1");
  });

  it("passes streaming and abort options through, and not its own", async () => {
    const controller = new AbortController();
    const onDelta = vi.fn();
    const onRestart = vi.fn();

    await generateThreadSummary("t1", "acc1", thread, { signal: controller.signal, onDelta, onRestart, force: true, reader: "Io" });

    const { req } = lastRequest();
    expect(req).toMatchObject({ signal: controller.signal, onDelta, onRestart });
    expect(req).not.toHaveProperty("force");
    expect(req).not.toHaveProperty("reader");
  });

  it("saves nothing when the request fails or the answer is empty", async () => {
    runAi.mockRejectedValueOnce(new AiError("AUTH_ERROR"));
    await expect(generateThreadSummary("t1", "acc1", thread)).rejects.toMatchObject({ code: "AUTH_ERROR" });

    answer("   \n ");
    await expect(generateThreadSummary("t1", "acc1", thread)).rejects.toMatchObject({ code: "BAD_RESPONSE" });

    expect(results.size).toBe(0);
  });
});

describe("readSavedThreadSummary", () => {
  it("is null when nothing was saved", async () => {
    expect(await readSavedThreadSummary("acc1", "t1", thread)).toBeNull();
  });

  it("says whether the saved summary still matches the messages", async () => {
    results.set("acc1|t1|summary|", { content: "Vecchio riassunto", fingerprint: "m2:m2", model: "qwen3" });

    expect(await readSavedThreadSummary("acc1", "t1", thread)).toEqual({ text: "Vecchio riassunto", model: "qwen3", current: true });
    expect(await readSavedThreadSummary("acc1", "t1", [...thread, createMockDbMessage({ id: "m3" })])).toEqual({
      text: "Vecchio riassunto",
      model: "qwen3",
      current: false,
    });
  });
});

describe("the closed cards", () => {
  it("are open until closed, and remembered per thread and account", async () => {
    expect(await isSummaryCollapsed("acc1", "t1")).toBe(false);

    await setSummaryCollapsed("acc1", "t1", true);

    expect(await isSummaryCollapsed("acc1", "t1")).toBe(true);
    expect(await isSummaryCollapsed("acc2", "t1")).toBe(false);
    expect(await isSummaryCollapsed("acc1", "t2")).toBe(false);
    expect(JSON.parse(settings.get(SUMMARY_COLLAPSED_SETTING) ?? "")).toEqual(["acc1:t1"]);
  });

  it("are read back from the settings after a restart", async () => {
    settings.set(SUMMARY_COLLAPSED_SETTING, JSON.stringify(["acc1:t1", 7, "acc1:t9"]));

    expect(await isSummaryCollapsed("acc1", "t9")).toBe(true);
    expect(await isSummaryCollapsed("acc1", "t2")).toBe(false);
  });

  it("can be opened again", async () => {
    await setSummaryCollapsed("acc1", "t1", true);
    await setSummaryCollapsed("acc1", "t2", true);
    await setSummaryCollapsed("acc1", "t1", false);

    expect(await isSummaryCollapsed("acc1", "t1")).toBe(false);
    expect(JSON.parse(settings.get(SUMMARY_COLLAPSED_SETTING) ?? "")).toEqual(["acc1:t2"]);
  });

  // The main window and each thread window run their own copy of this
  // module on the same saved list.
  it("do not lose what another window has closed or opened meanwhile", async () => {
    const otherWindowSaves = (keys: string[]) => settings.set(SUMMARY_COLLAPSED_SETTING, JSON.stringify(keys));
    await setSummaryCollapsed("acc1", "t1", true);

    otherWindowSaves(["acc1:t1", "acc1:altra-finestra"]);
    expect(await isSummaryCollapsed("acc1", "altra-finestra")).toBe(true);
    await setSummaryCollapsed("acc1", "t2", true);

    expect(JSON.parse(settings.get(SUMMARY_COLLAPSED_SETTING) ?? "")).toEqual(["acc1:t1", "acc1:altra-finestra", "acc1:t2"]);

    // The other window opens the card of "t1" again.
    otherWindowSaves(["acc1:altra-finestra", "acc1:t2"]);
    expect(await isSummaryCollapsed("acc1", "t1")).toBe(false);
    await setSummaryCollapsed("acc1", "t3", true);
    expect(JSON.parse(settings.get(SUMMARY_COLLAPSED_SETTING) ?? "")).toEqual(["acc1:altra-finestra", "acc1:t2", "acc1:t3"]);
  });

  it("forget the oldest ones beyond the cap", async () => {
    for (let i = 0; i < SUMMARY_COLLAPSED_MAX + 5; i++) await setSummaryCollapsed("acc1", `t${i}`, true);

    const saved = JSON.parse(settings.get(SUMMARY_COLLAPSED_SETTING) ?? "") as string[];
    expect(saved).toHaveLength(SUMMARY_COLLAPSED_MAX);
    expect(saved[0]).toBe("acc1:t5");
    expect(await isSummaryCollapsed("acc1", "t0")).toBe(false);
    expect(await isSummaryCollapsed("acc1", `t${SUMMARY_COLLAPSED_MAX + 4}`)).toBe(true);
  });

  it("start open when the saved value cannot be read, and keep working when it cannot be written", async () => {
    settings.set(SUMMARY_COLLAPSED_SETTING, "{rotto");
    expect(await isSummaryCollapsed("acc1", "t1")).toBe(false);

    vi.mocked(setSetting).mockRejectedValueOnce(new Error("disk full"));
    await setSummaryCollapsed("acc1", "t1", true);
    expect(await isSummaryCollapsed("acc1", "t1")).toBe(true);
  });
});
