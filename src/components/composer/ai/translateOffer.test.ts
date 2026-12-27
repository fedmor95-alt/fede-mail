import { describe, expect, it } from "vitest";
import { createMockDbMessage } from "@/test/mocks";
import { findTranslateOffer, lastIncomingMessage } from "./translateOffer";

const ENGLISH =
  "Hello Federico, thank you for your message. Could you please send me the updated quotation for the ten units we discussed last week? We would like to place the order before the end of the month.";
const ITALIAN =
  "Buongiorno Anna, grazie per il messaggio. Le mando in allegato il preventivo aggiornato per i dieci pezzi di cui abbiamo parlato la settimana scorsa, così potete fare l'ordine entro fine mese.";
const ENGLISH_REPLY =
  "Hello Anna, thank you for getting back to me. Please find attached the updated quotation for the ten units we talked about last week, so that you can place the order by the end of the month.";

const me = "io@example.com";

function conversation(...bodies: Array<{ from: string; text: string; html?: string }>) {
  return bodies.map((body, index) =>
    createMockDbMessage({
      id: `m${index}`,
      from_address: body.from,
      subject: "Quotation",
      body_text: body.text,
      body_html: body.html ?? null,
    }),
  );
}

describe("lastIncomingMessage", () => {
  it("is the last message the user did not send", () => {
    const messages = conversation(
      { from: "anna@example.com", text: "uno" },
      { from: "luca@example.com", text: "due" },
      { from: "IO@Example.com", text: "tre" },
    );

    expect(lastIncomingMessage(messages, [me])?.id).toBe("m1");
    expect(lastIncomingMessage(messages, [])?.id).toBe("m2");
    expect(lastIncomingMessage(conversation({ from: me, text: "solo io" }), [me])).toBeNull();
    expect(lastIncomingMessage([], [me])).toBeNull();
  });
});

describe("findTranslateOffer", () => {
  const received = conversation({ from: "anna@example.com", text: ENGLISH });

  it("offers the language of the last received message when the reply is in another", () => {
    expect(findTranslateOffer({ mode: "reply", messages: received, ownAddresses: [me], ownText: ITALIAN })).toBe("en");
    expect(findTranslateOffer({ mode: "replyAll", messages: received, ownAddresses: [me], ownText: ITALIAN })).toBe(
      "en",
    );
  });

  it("offers nothing when the reply is already in that language", () => {
    expect(
      findTranslateOffer({ mode: "reply", messages: received, ownAddresses: [me], ownText: ENGLISH_REPLY }),
    ).toBeNull();
  });

  it("offers nothing outside a reply", () => {
    expect(findTranslateOffer({ mode: "new", messages: received, ownAddresses: [me], ownText: ITALIAN })).toBeNull();
    expect(
      findTranslateOffer({ mode: "forward", messages: received, ownAddresses: [me], ownText: ITALIAN }),
    ).toBeNull();
  });

  it("offers nothing while the reply is too short to tell its language", () => {
    expect(
      findTranslateOffer({ mode: "reply", messages: received, ownAddresses: [me], ownText: "Va bene, grazie." }),
    ).toBeNull();
    expect(findTranslateOffer({ mode: "reply", messages: received, ownAddresses: [me], ownText: "" })).toBeNull();
  });

  it("looks at the last message received, not at the user's own last message", () => {
    const messages = conversation({ from: "anna@example.com", text: ENGLISH }, { from: me, text: ITALIAN });

    expect(findTranslateOffer({ mode: "reply", messages, ownAddresses: [me], ownText: ITALIAN })).toBe("en");
    // Without knowing which address is the user's, the last message is theirs: Italian, like the reply.
    expect(findTranslateOffer({ mode: "reply", messages, ownAddresses: [], ownText: ITALIAN })).toBeNull();
  });

  it("offers nothing when the conversation holds only the user's own messages", () => {
    const messages = conversation({ from: me, text: ENGLISH });

    expect(findTranslateOffer({ mode: "reply", messages, ownAddresses: [me], ownText: ITALIAN })).toBeNull();
  });

  it("offers nothing when the received message has no text to judge", () => {
    const empty = conversation({ from: "anna@example.com", text: "" });
    const short = conversation({ from: "anna@example.com", text: "Ok thanks" });

    expect(findTranslateOffer({ mode: "reply", messages: empty, ownAddresses: [me], ownText: ITALIAN })).toBeNull();
    expect(findTranslateOffer({ mode: "reply", messages: short, ownAddresses: [me], ownText: ITALIAN })).toBeNull();
  });

  it("reads the received message's HTML body when it has one", () => {
    const messages = conversation({
      from: "anna@example.com",
      text: "",
      html: `<div><p>${ENGLISH}</p></div>`,
    });

    expect(findTranslateOffer({ mode: "reply", messages, ownAddresses: [me], ownText: ITALIAN })).toBe("en");
  });

  it("judges the received message by what its sender wrote, not by the text it quotes", () => {
    const messages = conversation({
      from: "anna@example.com",
      text: `${ENGLISH}\n\nIl 3 mar 2026, Federico <io@example.com> ha scritto:\n> ${ITALIAN}\n> ${ITALIAN}`,
    });

    expect(findTranslateOffer({ mode: "reply", messages, ownAddresses: [me], ownText: ITALIAN })).toBe("en");
  });
});
