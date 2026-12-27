import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * The translation service on the real router, with a line of more than one
 * step: what a failed group costs, what is kept, and what the switches stop.
 * Only the accounts, the providers and the database are replaced.
 */

const { settings, accounts, clients, results } = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  accounts: [] as unknown[],
  clients: new Map<string, { generate: ReturnType<typeof vi.fn> }>(),
  results: new Map<string, { content: string; fingerprint: string; model: string | null }>(),
}));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    settings.set(key, value);
  }),
  bumpDayCounter: vi.fn(async () => {}),
  readDayCounter: () => 0,
}));

vi.mock("@/services/db/aiAccounts", () => ({
  listAiAccounts: vi.fn(async () => accounts),
}));

vi.mock("./providerManager", () => ({
  getProviderClient: vi.fn(async (account: { id: string }) => {
    const client = clients.get(account.id);
    if (!client) throw new Error(`no fake client for ${account.id}`);
    return client;
  }),
}));

vi.mock("@/services/db/aiResults", () => ({
  getAiResult: vi.fn(async (accountId: string, threadId: string, kind: string, key = "", fingerprint?: string) => {
    const row = results.get(`${accountId}|${threadId}|${kind}|${key}`);
    if (!row || (fingerprint !== undefined && row.fingerprint !== fingerprint)) return null;
    return { content: row.content, model: row.model, createdAt: 0 };
  }),
  saveAiResult: vi.fn(
    async (
      accountId: string,
      threadId: string,
      kind: string,
      content: string,
      opts: { key?: string; fingerprint?: string; model?: string } = {},
    ) => {
      results.set(`${accountId}|${threadId}|${kind}|${opts.key ?? ""}`, {
        content,
        fingerprint: opts.fingerprint ?? "",
        model: opts.model ?? null,
      });
    },
  ),
}));

import { resetAiRouterState } from "./router";
import { AiError } from "./errors";
import { translateEmailHtml, translateMessage, translateText, type MessageToTranslate } from "./translation";
import { resetAiStatusStore } from "@/stores/aiStatusStore";
import type { AiAccount, AiRequest } from "./types";

type Generate = (req: AiRequest) => Promise<string>;

interface Item {
  i: number;
  text: string;
}

function itemsOf(req: AiRequest): Item[] {
  const content = req.messages[0]!.content;
  const open = "<email_content>\n";
  return JSON.parse(content.slice(content.indexOf(open) + open.length, content.lastIndexOf("\n</email_content>"))) as Item[];
}

/** Every text comes back with the account's name in front. */
const good =
  (name: string): Generate =>
  async (req) =>
    JSON.stringify({ translations: itemsOf(req).map((item) => `${name}: ${item.text.slice(0, 7)}`) });
/** An answer with the wrong number of items. */
const useless: Generate = async () => JSON.stringify({ translations: [] });

function addAccount(id: string, generate: Generate) {
  const account: AiAccount = { id, kind: "claude", label: id.toUpperCase(), baseUrl: null, secret: "key", meta: {}, createdAt: 0 };
  accounts.push(account);
  const fake = vi.fn<Generate>(generate);
  clients.set(id, { generate: fake });
  return fake;
}

function setLine(...ids: string[]) {
  settings.set("ai_line", JSON.stringify(ids.map((accountId) => ({ accountId, model: `${accountId}-model` }))));
}

const group = (n: number) => `Group ${n} text. `.repeat(180).trim();
const threeGroups = [0, 1, 2].map((n) => `<p>${group(n)}</p>`).join("");
const message: MessageToTranslate = {
  accountId: "acc-1",
  threadId: "thread-1",
  id: "msg-1",
  subject: null,
  bodyHtml: threeGroups,
  bodyText: null,
};
const paragraphs = (html: string | null) =>
  Array.from(new DOMParser().parseFromString(html ?? "", "text/html").querySelectorAll("p")).map((p) => p.textContent!);

beforeEach(() => {
  vi.clearAllMocks();
  settings.clear();
  accounts.length = 0;
  clients.clear();
  results.clear();
  resetAiRouterState();
  resetAiStatusStore();
});

describe("translation on the real router", () => {
  it("passes a group the first model answered badly to the next model on the line", async () => {
    const a = addAccount("a", useless);
    const b = addAccount("b", good("B"));
    setLine("a", "b");

    const out = await translateEmailHtml("<p>Hello</p><p>World</p>", "it");

    expect(out).toBe("<p>B: Hello</p><p>B: World</p>");
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("asks each model once, not twice, for a group none of them can translate", async () => {
    const a = addAccount("a", useless);
    const b = addAccount("b", useless);
    setLine("a", "b");

    await expect(translateEmailHtml("<p>Hello</p><p>World</p>", "it")).rejects.toMatchObject({ code: "BAD_RESPONSE" });

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("gives a lone model a second try, and no more", async () => {
    const a = addAccount("a", useless);
    setLine("a");

    await expect(translateEmailHtml("<p>Hello</p>", "it")).rejects.toMatchObject({ code: "BAD_RESPONSE" });

    expect(a).toHaveBeenCalledTimes(2);
  });

  it("keeps the groups already paid for when a later one fails on every model, and retries only that one", async () => {
    const failSecond =
      (name: string): Generate =>
      async (req) => {
        if (itemsOf(req)[0]!.text.startsWith("Group 1")) throw new AiError("NETWORK_ERROR");
        return good(name)(req);
      };
    const a = addAccount("a", failSecond("A"));
    const b = addAccount("b", failSecond("B"));
    setLine("a", "b");

    const first = await translateMessage(message, "it");

    // Stopped at the second group: the first is kept and shown, with the reason.
    expect(paragraphs(first.bodyHtml)).toEqual(["A: Group 0", group(1), group(2)]);
    expect(first.untranslated).toBe(2);
    expect(first.stopped).toBe("Il servizio AI non è raggiungibile. Controlla la connessione.");
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(1);

    // «Riprova» when the network is back: the first group is not sent again.
    resetAiRouterState();
    a.mockImplementation(good("A"));
    a.mockClear();
    const second = await translateMessage(message, "it", { retry: true });

    expect(a.mock.calls.map(([req]) => itemsOf(req)[0]!.text.slice(0, 7))).toEqual(["Group 1", "Group 2"]);
    expect(second.untranslated).toBe(0);
    expect(second.stopped).toBeNull();
    expect(paragraphs(second.bodyHtml)).toEqual(["A: Group 0", "A: Group 1", "A: Group 2"]);
  });

  it("sends nothing while translation, or all of AI, is switched off", async () => {
    const a = addAccount("a", good("A"));
    setLine("a");

    settings.set("ai_translation", "false");
    await expect(translateMessage(message, "it")).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
    await expect(translateText("<p>Hello</p>", "it")).rejects.toMatchObject({ code: "NOT_CONFIGURED" });

    settings.delete("ai_translation");
    settings.set("ai_enabled", "false");
    await expect(translateEmailHtml("<p>Hello</p>", "it")).rejects.toMatchObject({ code: "NOT_CONFIGURED" });

    expect(a).not.toHaveBeenCalled();
  });

  it("stops between two requests when the switch is turned off meanwhile", async () => {
    const a = addAccount("a", async (req) => {
      settings.set("ai_translation", "false");
      return good("A")(req);
    });
    setLine("a");

    await expect(translateMessage(message, "it")).rejects.toMatchObject({ code: "NOT_CONFIGURED" });

    expect(a).toHaveBeenCalledTimes(1);
  });

  it("translates short composer HTML through numbered pieces, whatever the model writes back", async () => {
    const a = addAccount("a", async (req) => {
      // The stream carries the same hostile text.
      req.onDelta?.('<img src=x onerror="alert(1)">');
      return JSON.stringify({ translations: itemsOf(req).map(() => '<img src=x onerror="alert(1)">') });
    });
    setLine("a");
    const deltas: string[] = [];

    const out = await translateText("<p>Hi <b>Mario</b></p>", "it", { onDelta: (text) => deltas.push(text) });

    expect(a).toHaveBeenCalledTimes(1);
    expect(a.mock.calls[0]![0].system).toContain("JSON array");
    const doc = new DOMParser().parseFromString(out, "text/html");
    expect(doc.querySelector("img")).toBeNull();
    expect(doc.querySelectorAll("p, b").length).toBe(2);
    expect(deltas).toEqual([out]);
  });
});
