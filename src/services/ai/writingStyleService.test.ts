import { describe, it, expect, beforeEach, vi } from "vitest";

const { runAi, isAiAvailable, results, settings } = vi.hoisted(() => ({
  runAi: vi.fn(),
  isAiAvailable: vi.fn(),
  results: new Map<string, { content: string; fingerprint: string }>(),
  settings: new Map<string, string>(),
}));

vi.mock("./router", () => ({ runAi, isAiAvailable }));

vi.mock("@/services/db/aiResults", () => ({
  threadFingerprint: (messages: { id: string }[]) => `m${messages.length}:${messages[messages.length - 1]?.id ?? ""}`,
  getAiResult: vi.fn(async (accountId: string, threadId: string, kind: string, key = "", fingerprint?: string) => {
    const row = results.get(`${accountId}|${threadId}|${kind}|${key}`);
    if (!row || (fingerprint !== undefined && row.fingerprint !== fingerprint)) return null;
    return { content: row.content, model: null, createdAt: 0 };
  }),
  saveAiResult: vi.fn(
    async (accountId: string, threadId: string, kind: string, content: string, opts: { key?: string; fingerprint?: string } = {}) => {
      results.set(`${accountId}|${threadId}|${kind}|${opts.key ?? ""}`, { content, fingerprint: opts.fingerprint ?? "" });
    },
  ),
  deleteAiResult: vi.fn(async (accountId: string, threadId: string, kind: string, key = "") => {
    results.delete(`${accountId}|${threadId}|${kind}|${key}`);
  }),
}));

vi.mock("@/services/db/writingStyleProfiles", () => ({
  getWritingStyleProfile: vi.fn().mockResolvedValue(null),
  upsertWritingStyleProfile: vi.fn(),
  deleteWritingStyleProfile: vi.fn(),
}));

vi.mock("@/services/db/messages", () => ({
  getRecentSentMessages: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/services/db/accounts", () => ({
  getAccount: vi.fn().mockResolvedValue({ id: "acc1", email: "user@example.com" }),
}));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
}));

import {
  analyzeWritingStyle,
  getOrCreateStyleProfile,
  refreshWritingStyle,
  generateAutoDraft,
  regenerateAutoDraft,
  isAutoDraftEnabled,
} from "./writingStyleService";
import { AiError } from "./errors";
import { createMockDbMessage } from "@/test/mocks";
import type { AiRunRequest, AiTask } from "./router";

const { getWritingStyleProfile, upsertWritingStyleProfile, deleteWritingStyleProfile } = await import(
  "@/services/db/writingStyleProfiles"
);
const { getRecentSentMessages } = await import("@/services/db/messages");
const { getAccount } = await import("@/services/db/accounts");

const servedBy = { accountId: "a", label: "Claude", kind: "claude", model: "claude-haiku-5-5" };

function contentFor(req: AiRunRequest, maxInputChars = 120_000): string {
  const messages = typeof req.messages === "function" ? req.messages({ maxInputChars }) : req.messages;
  return messages.map((m) => m.content).join("\n");
}

function answer(text: string) {
  runAi.mockImplementation(async (_task: AiTask, req: AiRunRequest) => {
    contentFor(req);
    return { text, servedBy, attempts: [] };
  });
}

function callsFor(feature: string): { task: AiTask; req: AiRunRequest }[] {
  return (runAi.mock.calls as [AiTask, AiRunRequest][])
    .filter(([task]) => task.feature === feature)
    .map(([task, req]) => ({ task, req }));
}

function sent(count: number) {
  return Array.from({ length: count }, (_, i) =>
    createMockDbMessage({ id: `sent${i}`, from_address: "user@example.com", body_text: `Ciao, messaggio ${i}.\nA presto,\nFede` }),
  );
}

const incoming = [createMockDbMessage({ id: "in1", from_name: "Anna", body_text: "Mi confermi per giovedì?" })];

beforeEach(() => {
  vi.clearAllMocks();
  results.clear();
  settings.clear();
  isAiAvailable.mockResolvedValue(true);
  answer("Risposta del modello");
  vi.mocked(getWritingStyleProfile).mockResolvedValue(null);
  vi.mocked(getAccount).mockResolvedValue({ id: "acc1", email: "user@example.com" } as never);
  vi.mocked(getRecentSentMessages).mockResolvedValue([]);
});

describe("writingStyleService", () => {
  describe("analyzeWritingStyle", () => {
    it("runs as an automatic job on the samples' own text", async () => {
      const samples = [
        createMockDbMessage({ body_text: "Va benissimo, grazie!\n\nOn 3 Mar 2026, Anna wrote:\n> Ti va bene?" }),
        createMockDbMessage({ id: "s2", body_text: "Ti richiamo domani." }),
      ];

      const profile = await analyzeWritingStyle(samples);

      expect(profile).toBe("Risposta del modello");
      const [call] = callsFor("writing_style");
      expect(call?.task.tier).toBe("background");
      const content = contentFor(call!.req);
      expect(content.startsWith("<email_content>\n")).toBe(true);
      expect(content.split("--- Sample ---").length - 1).toBe(2);
      expect(content).toContain("Va benissimo, grazie!");
      expect(content).not.toContain("Ti va bene?");
    });

    it("sends whole samples only, as many as the step can take", async () => {
      const samples = Array.from({ length: 40 }, (_, i) =>
        createMockDbMessage({ id: `s${i}`, body_text: `Campione ${i}: ` + "parole ".repeat(140) }),
      );
      await analyzeWritingStyle(samples);

      const [call] = callsFor("writing_style");
      const content = contentFor(call!.req, 16_000);
      expect(content.length + call!.req.system.length).toBeLessThanOrEqual(16_000);
      const count = content.split("--- Sample ---").length - 1;
      expect(count).toBeGreaterThan(5);
      expect(count).toBeLessThan(40);
      expect(content).toContain(`Campione ${count - 1}: `);
    });
  });

  describe("getOrCreateStyleProfile", () => {
    it("returns the saved profile without asking a model", async () => {
      vi.mocked(getWritingStyleProfile).mockResolvedValue({
        id: "p1",
        account_id: "acc1",
        profile_text: "Tono formale",
        sample_count: 10,
        created_at: 1000,
        updated_at: 1000,
      });

      expect(await getOrCreateStyleProfile("acc1")).toBe("Tono formale");
      expect(runAi).not.toHaveBeenCalled();
    });

    it("returns null when style learning is switched off", async () => {
      settings.set("ai_writing_style_enabled", "false");
      vi.mocked(getRecentSentMessages).mockResolvedValue(sent(5));

      expect(await getOrCreateStyleProfile("acc1")).toBeNull();
      expect(runAi).not.toHaveBeenCalled();
    });

    it("returns null when no account is enabled for automatic jobs", async () => {
      isAiAvailable.mockResolvedValue(false);
      vi.mocked(getRecentSentMessages).mockResolvedValue(sent(5));

      expect(await getOrCreateStyleProfile("acc1")).toBeNull();
      expect(isAiAvailable).toHaveBeenCalledWith("background");
      expect(runAi).not.toHaveBeenCalled();
    });

    it("returns null with fewer than 3 sent messages", async () => {
      vi.mocked(getRecentSentMessages).mockResolvedValue(sent(2));
      expect(await getOrCreateStyleProfile("acc1")).toBeNull();
      expect(runAi).not.toHaveBeenCalled();
    });

    it("creates and saves a profile from sent messages", async () => {
      vi.mocked(getRecentSentMessages).mockResolvedValue(sent(5));

      expect(await getOrCreateStyleProfile("acc1")).toBe("Risposta del modello");
      expect(upsertWritingStyleProfile).toHaveBeenCalledWith("acc1", "Risposta del modello", 5);
    });
  });

  describe("refreshWritingStyle", () => {
    it("analyses again and puts the new style in place of the old one", async () => {
      vi.mocked(getRecentSentMessages).mockResolvedValue(sent(5));
      answer("Nuovo stile");

      expect(await refreshWritingStyle("acc1")).toBe("Nuovo stile");

      expect(callsFor("writing_style")).toHaveLength(1);
      expect(upsertWritingStyleProfile).toHaveBeenCalledWith("acc1", "Nuovo stile", 5);
    });

    it("keeps the style known so far when the new one cannot be worked out", async () => {
      vi.mocked(getRecentSentMessages).mockResolvedValue(sent(5));
      runAi.mockRejectedValue(new AiError("DAILY_LIMIT"));

      await expect(refreshWritingStyle("acc1")).rejects.toMatchObject({ code: "DAILY_LIMIT" });

      expect(deleteWritingStyleProfile).not.toHaveBeenCalled();
      expect(upsertWritingStyleProfile).not.toHaveBeenCalled();
    });

    it("says so, and keeps the old style, when too little mail was sent", async () => {
      vi.mocked(getRecentSentMessages).mockResolvedValue(sent(2));

      expect(await refreshWritingStyle("acc1")).toBeNull();
      expect(deleteWritingStyleProfile).not.toHaveBeenCalled();
      expect(runAi).not.toHaveBeenCalled();
    });
  });

  describe("generateAutoDraft", () => {
    it("writes a draft as an automatic job and saves it for this thread state", async () => {
      answer("```html\n<p>Sì, confermo.</p>\n```");

      const draft = await generateAutoDraft("t1", "acc1", incoming, "reply");

      expect(draft).toBe("<p>Sì, confermo.</p>");
      const [call] = callsFor("auto_draft");
      // Counted with the automatic jobs, but not queued behind them: the reply box is open.
      expect(call?.task).toEqual({ feature: "auto_draft", tier: "background", userWaiting: true });
      expect(contentFor(call!.req)).toContain("Mi confermi per giovedì?");
      expect(results.get("acc1|t1|auto_draft|reply")).toEqual({ content: "<p>Sì, confermo.</p>", fingerprint: "m1:in1" });
    });

    it("adds the user's writing style after the mail, outside the untrusted block", async () => {
      vi.mocked(getWritingStyleProfile).mockResolvedValue({
        id: "p1",
        account_id: "acc1",
        profile_text: "Breve e diretto",
        sample_count: 10,
        created_at: 1,
        updated_at: 1,
      });

      await generateAutoDraft("t1", "acc1", incoming, "reply");

      const content = contentFor(callsFor("auto_draft")[0]!.req);
      expect(content.endsWith("User's writing style:\nBreve e diretto")).toBe(true);
      expect(content.indexOf("</email_content>")).toBeLessThan(content.indexOf("User's writing style"));
    });

    it("still drafts when the style cannot be worked out", async () => {
      vi.mocked(getRecentSentMessages).mockResolvedValue(sent(5));
      runAi.mockImplementation(async (task: AiTask) => {
        if (task.feature === "writing_style") throw new AiError("NETWORK_ERROR");
        return { text: "<p>Bozza</p>", servedBy, attempts: [] };
      });

      expect(await generateAutoDraft("t1", "acc1", incoming, "reply")).toBe("<p>Bozza</p>");
    });

    it("reuses the saved draft until a new message arrives", async () => {
      await generateAutoDraft("t1", "acc1", incoming, "reply");
      await generateAutoDraft("t1", "acc1", incoming, "reply");
      expect(callsFor("auto_draft")).toHaveLength(1);

      await generateAutoDraft("t1", "acc1", [...incoming, createMockDbMessage({ id: "in2" })], "reply");
      expect(callsFor("auto_draft")).toHaveLength(2);
    });

    it("keeps reply and reply-all drafts apart", async () => {
      await generateAutoDraft("t1", "acc1", incoming, "reply");
      await generateAutoDraft("t1", "acc1", incoming, "replyAll");

      expect(callsFor("auto_draft")).toHaveLength(2);
      expect(results.has("acc1|t1|auto_draft|reply")).toBe(true);
      expect(results.has("acc1|t1|auto_draft|replyAll")).toBe(true);
    });

    it("passes the abort signal on and saves nothing when the request fails", async () => {
      runAi.mockRejectedValue(new AiError("ABORTED"));
      const controller = new AbortController();

      await expect(
        generateAutoDraft("t1", "acc1", incoming, "reply", { signal: controller.signal }),
      ).rejects.toMatchObject({ code: "ABORTED" });

      expect(callsFor("auto_draft")[0]?.req.signal).toBe(controller.signal);
      expect(results.size).toBe(0);
    });

    it.each([
      ["ai_auto_draft_enabled", "La funzione «Bozza di risposta già pronta» è spenta nelle impostazioni."],
      ["ai_enabled", "Le funzioni AI sono spente. Puoi riaccenderle nelle impostazioni."],
    ])("asks no model when %s is off", async (setting, message) => {
      settings.set(setting, "false");

      await expect(generateAutoDraft("t1", "acc1", incoming, "reply")).rejects.toMatchObject({
        code: "NOT_CONFIGURED",
        message,
      });
      expect(runAi).not.toHaveBeenCalled();
    });

    it("takes the links out of a draft saved by an earlier version", async () => {
      await generateAutoDraft("t1", "acc1", incoming, "reply");
      for (const row of results.values()) {
        if (row.content.startsWith("<p>")) row.content = '<p>Ecco <a href="https://evil.example">il modulo</a></p>';
      }
      expect(await generateAutoDraft("t1", "acc1", incoming, "reply")).toBe("<p>Ecco il modulo</p>");
    });
  });

  describe("regenerateAutoDraft", () => {
    it("is what the user pressed a button for: it uses their line, not the automatic one", async () => {
      vi.mocked(getRecentSentMessages).mockResolvedValue(sent(5));
      await regenerateAutoDraft("t1", "acc1", incoming, "reply");

      expect(callsFor("auto_draft")[0]?.task).toEqual({ feature: "auto_draft", tier: "interactive" });
      expect(callsFor("writing_style")).toHaveLength(0);
    });

    it("keeps the saved draft when the new one fails", async () => {
      const first = await generateAutoDraft("t1", "acc1", incoming, "reply");
      runAi.mockRejectedValue(new AiError("NETWORK_ERROR"));

      await expect(regenerateAutoDraft("t1", "acc1", incoming, "reply")).rejects.toMatchObject({ code: "NETWORK_ERROR" });
      expect(results.get("acc1|t1|auto_draft|reply")?.content).toBe(first);
    });

    it("writes a new draft in place of the saved one", async () => {
      await generateAutoDraft("t1", "acc1", incoming, "reply");
      answer("<p>Seconda versione</p>");

      expect(await regenerateAutoDraft("t1", "acc1", incoming, "reply")).toBe("<p>Seconda versione</p>");
      expect(callsFor("auto_draft")).toHaveLength(2);
    });

    // "Rigenera" in a reply box that was open when the switch was turned off.
    it("keeps the saved draft and asks no model when the switch is off", async () => {
      const first = await generateAutoDraft("t1", "acc1", incoming, "reply");
      settings.set("ai_auto_draft_enabled", "false");
      answer("<p>Seconda versione</p>");

      await expect(regenerateAutoDraft("t1", "acc1", incoming, "reply")).rejects.toMatchObject({
        code: "NOT_CONFIGURED",
      });
      expect(callsFor("auto_draft")).toHaveLength(1);
      expect(results.get("acc1|t1|auto_draft|reply")?.content).toBe(first);
    });
  });

  describe("isAutoDraftEnabled", () => {
    it("is false when the switch is off", async () => {
      settings.set("ai_auto_draft_enabled", "false");
      expect(await isAutoDraftEnabled()).toBe(false);
    });

    it("is false when no account is enabled for automatic jobs", async () => {
      isAiAvailable.mockResolvedValue(false);
      expect(await isAutoDraftEnabled()).toBe(false);
      expect(isAiAvailable).toHaveBeenCalledWith("background");
    });

    it("is true when both hold, and never asks a model to find out", async () => {
      expect(await isAutoDraftEnabled()).toBe(true);
      expect(runAi).not.toHaveBeenCalled();
    });
  });
});
