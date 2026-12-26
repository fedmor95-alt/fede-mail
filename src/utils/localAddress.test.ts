import { describe, it, expect } from "vitest";
import { isLocalHost, isThisComputer } from "./localAddress";

const hostOf = (url: string) => new URL(url).hostname;

describe("isLocalHost", () => {
  it.each([
    "http://localhost:11434",
    "http://127.0.0.1",
    "http://0.0.0.0:8080",
    "http://192.168.1.1/admin",
    "http://10.0.0.5",
    "http://172.20.0.1",
    "http://169.254.169.254/latest",
    "http://100.100.1.1",
    "http://nas",
    "http://nas.local.",
    "http://[::1]:80",
    "http://[::]:80",
    "http://[::ffff:127.0.0.1]",
    "http://[::ffff:192.168.0.1]",
    "http://[fd00::1]",
    "http://[fe80::1]",
    // Other spellings of 127.0.0.1, which the URL parser normalizes.
    "http://2130706433",
    "http://0x7f.1",
  ])("%s is of this computer or network", (url) => {
    expect(isLocalHost(hostOf(url))).toBe(true);
  });

  it.each(["https://example.com", "https://8.8.8.8", "https://[2606:4700::1111]", "https://[::ffff:8.8.8.8]", "https://local.example.com"])(
    "%s is on the internet",
    (url) => {
      expect(isLocalHost(hostOf(url))).toBe(false);
    },
  );
});

describe("isThisComputer", () => {
  it("tells this computer from another one of the same network", () => {
    expect(["http://localhost:1", "http://127.0.0.1", "http://[::1]"].map((u) => isThisComputer(hostOf(u)))).toEqual([true, true, true]);
    expect(["http://192.168.1.4", "http://nas", "https://example.com"].map((u) => isThisComputer(hostOf(u)))).toEqual([false, false, false]);
  });
});
