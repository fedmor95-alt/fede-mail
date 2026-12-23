import { describe, it, expect } from "vitest";
import { textMark } from "./mark";

describe("textMark", () => {
  it("is the same for the same text and different for a different one", () => {
    expect(textMark("sk-ant-key-1")).toBe(textMark("sk-ant-key-1"));
    expect(textMark("sk-ant-key-1")).not.toBe(textMark("sk-ant-key-2"));
    expect(textMark("")).not.toBe(textMark(" "));
  });

  it("is short and does not contain what it was made from", () => {
    const secret = "sk-ant-a-very-long-secret-value-0123456789";
    const mark = textMark(secret);

    expect(mark).toMatch(/^[0-9a-f]{1,8}$/);
    expect(secret).not.toContain(mark);
  });
});
