import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import type { AssistantSource } from "@/services/ai/assistant";
import { AssistantText, inlineParts, parseAssistantText } from "./AssistantText";

function source(n: number): AssistantSource {
  return {
    n,
    accountId: "acc-1",
    threadId: `t-${n}`,
    messageId: `m-${n}`,
    subject: `Fattura ${n}`,
    from: "Giulia",
    date: 1,
    excerpt: "",
  };
}

describe("parseAssistantText", () => {
  it("splits paragraphs at empty lines and keeps the lines of each", () => {
    expect(parseAssistantText("Prima riga\nseconda riga\n\n\nAltro paragrafo")).toEqual([
      { kind: "paragraph", lines: ["Prima riga", "seconda riga"] },
      { kind: "paragraph", lines: ["Altro paragrafo"] },
    ]);
  });

  it("reads bullet and numbered lists, and what interrupts them", () => {
    expect(parseAssistantText("Ecco:\n- uno\n* due\n• tre\nFine\n1. primo\n2) secondo")).toEqual([
      { kind: "paragraph", lines: ["Ecco:"] },
      { kind: "list", ordered: false, items: ["uno", "due", "tre"] },
      { kind: "paragraph", lines: ["Fine"] },
      { kind: "list", ordered: true, items: ["primo", "secondo"] },
    ]);
  });

  it("joins an indented line to the list item above it", () => {
    expect(parseAssistantText("- uno\n  che continua\n- due")).toEqual([
      { kind: "list", ordered: false, items: ["uno che continua", "due"] },
    ]);
  });

  it("shows a heading as a line in bold", () => {
    expect(parseAssistantText("## Riassunto\nTesto")).toEqual([
      { kind: "paragraph", lines: ["**Riassunto**"] },
      { kind: "paragraph", lines: ["Testo"] },
    ]);
  });

  it("is empty for an empty text", () => {
    expect(parseAssistantText(" \n\n ")).toEqual([]);
  });
});

describe("inlineParts", () => {
  const known = new Set([1, 2]);

  it("finds bold text and the citations of known sources", () => {
    expect(inlineParts("Costa **300 euro** [1], vedi [2].", known)).toEqual([
      { kind: "text", text: "Costa ", bold: false },
      { kind: "text", text: "300 euro", bold: true },
      { kind: "text", text: " ", bold: false },
      { kind: "citation", n: 1, bold: false },
      { kind: "text", text: ", vedi ", bold: false },
      { kind: "citation", n: 2, bold: false },
      { kind: "text", text: ".", bold: false },
    ]);
  });

  it("splits a mark with several numbers", () => {
    expect(inlineParts("Vedi [1, 2]", known)).toEqual([
      { kind: "text", text: "Vedi ", bold: false },
      { kind: "citation", n: 1, bold: false },
      { kind: "citation", n: 2, bold: false },
    ]);
  });

  it("leaves as text a number that is no source, and a placeholder", () => {
    expect(inlineParts("Paga [3] entro [data]", known)).toEqual([{ kind: "text", text: "Paga [3] entro [data]", bold: false }]);
    expect(inlineParts("Vedi [1, 9]", known)).toEqual([{ kind: "text", text: "Vedi [1, 9]", bold: false }]);
  });

  it("does not make bold what an unpaired pair of asterisks opens", () => {
    expect(inlineParts("2 ** 3 fa 8", known)).toEqual([
      { kind: "text", text: "2 ", bold: false },
      { kind: "text", text: "** 3 fa 8", bold: false },
    ]);
  });
});

describe("AssistantText", () => {
  it("renders paragraphs, lists and bold", () => {
    const { container } = render(<AssistantText text={"Ciao **Federico**\n\n- uno\n- due\n\n1. primo"} />);
    expect(container.querySelectorAll("p")).toHaveLength(1);
    expect(container.querySelector("strong")).toHaveTextContent("Federico");
    expect(container.querySelectorAll("ul > li")).toHaveLength(2);
    expect(container.querySelectorAll("ol > li")).toHaveLength(1);
  });

  it("never turns the model's text into markup", () => {
    const hostile = '<img src=x onerror="alert(1)"> <script>alert(2)</script> <a href="https://evil.example">clicca</a> [link](https://evil.example)';
    const { container } = render(<AssistantText text={hostile} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(container.textContent).toContain("[link](https://evil.example)");
  });

  it("makes each citation a button that opens its source", () => {
    const onOpenSource = vi.fn();
    const sources = [source(1), source(2)];
    render(<AssistantText text="L'importo è 300 euro [2]." sources={sources} onOpenSource={onOpenSource} />);
    const button = screen.getByRole("button", { name: "Apri la fonte 2: Fattura 2" });
    expect(button).toHaveTextContent("2");
    fireEvent.click(button);
    expect(onOpenSource).toHaveBeenCalledWith(sources[1]);
  });

  it("shows no button without sources", () => {
    render(<AssistantText text="Vedi [1]." />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Vedi [1].")).toBeInTheDocument();
  });
});
