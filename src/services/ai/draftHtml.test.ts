import { describe, it, expect } from "vitest";
import { draftAsHtml } from "./draftHtml";

describe("draftAsHtml", () => {
  it("turns paragraphs into HTML, keeping the line breaks inside them", () => {
    expect(draftAsHtml("Gentile Giulia,\n\nconfermo il preventivo.\nA presto\n\n\nFederico")).toBe(
      "<p>Gentile Giulia,</p><p>confermo il preventivo.<br>A presto</p><p>Federico</p>",
    );
  });

  it("lets no markup through: what looks like HTML is shown as text", () => {
    const html = draftAsHtml('Ciao <img src=x onerror="alert(1)"> & <script>alert(2)</script>');
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&amp;");
  });

  it("is empty for an empty draft", () => {
    expect(draftAsHtml("   \n\n ")).toBe("");
  });
});
