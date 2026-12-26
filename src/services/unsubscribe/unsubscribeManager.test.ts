import { describe, it, expect, beforeEach, vi } from "vitest";

const { pluginFetch, openUrl, execute } = vi.hoisted(() => ({
  pluginFetch: vi.fn(),
  openUrl: vi.fn(async (_url: string) => {}),
  execute: vi.fn(async (_sql: string, _params?: unknown[]) => ({ rowsAffected: 1 })),
}));

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: pluginFetch }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("../db/connection", () => ({ getDb: async () => ({ select: vi.fn(async () => []), execute }) }));

import { executeUnsubscribe } from "./unsubscribeManager";

const ONE_CLICK = "List-Unsubscribe=One-Click";

function unsubscribe(header: string) {
  return executeUnsubscribe("acc1", "t1", "news@example.com", "News", header, ONE_CLICK);
}

beforeEach(() => {
  vi.clearAllMocks();
  pluginFetch.mockResolvedValue({ ok: true, status: 200 });
});

describe("executeUnsubscribe", () => {
  it("unsubscribes with one request to a public https address, following no redirect", async () => {
    expect(await unsubscribe("<https://news.example.com/u?id=1>")).toEqual({ method: "http_post", success: true });

    expect(pluginFetch).toHaveBeenCalledWith(
      "https://news.example.com/u?id=1",
      expect.objectContaining({ method: "POST", maxRedirections: 0 }),
    );
    expect(openUrl).not.toHaveBeenCalled();
  });

  // The header is written by whoever sent the mail.
  it.each([
    "http://news.example.com/u",
    "https://192.168.1.1/reboot",
    "https://localhost:8443/quit",
    "https://[::ffff:127.0.0.1]/quit",
    "https://router/reset",
  ])("sends nothing by itself to %s", async (address) => {
    await unsubscribe(`<${address}>`);
    expect(pluginFetch).not.toHaveBeenCalled();
    expect(openUrl).toHaveBeenCalledWith(address);
  });

  it("opens the page when the address answers with a redirect", async () => {
    pluginFetch.mockResolvedValue({ ok: false, status: 302 });
    expect(await unsubscribe("<https://news.example.com/u>")).toEqual({ method: "browser", success: true });
  });
});
