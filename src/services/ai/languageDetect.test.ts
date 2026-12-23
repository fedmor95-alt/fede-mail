import { describe, it, expect } from "vitest";
import { detectLanguage, detectMessageLanguage, stripSignature, MIN_DETECT_LETTERS } from "./languageDetect";
import { MIN_OFFER_CONFIDENCE } from "./translation";

const ITALIAN = [
  "Buongiorno Federico, le confermo l'appuntamento di giovedì alle 15 presso i nostri uffici. In allegato trova il preventivo aggiornato con le modifiche richieste. Resto a disposizione per qualsiasi chiarimento.",
  "Ciao, ti giro il file che mi avevi chiesto ieri. Fammi sapere se va bene così oppure se devo cambiare qualcosa prima di mandarlo al cliente. Grazie mille e a presto!",
  "Gentile cliente, la sua fattura n. 2026/1182 di € 1.250,00 è disponibile nell'area riservata. Il pagamento è previsto entro il 31/01/2027 tramite bonifico bancario.",
  "Ciao Fede, confermo per domani alle 10. Porto io il proiettore e le slide stampate per tutti.",
  "Buonasera, in allegato la fattura di dicembre. Cordiali saluti, Studio Rossi e associati di Milano",
  "Ok perfetto grazie mille, allora procediamo così e ci aggiorniamo lunedì prossimo in call.",
  "Salve, vorrei sapere se è ancora disponibile l'appartamento in via Garibaldi e se è possibile fissare una visita per sabato mattina. Grazie",
  "Abbiamo ricevuto la tua richiesta di reset della password. Clicca sul pulsante qui sotto per impostarne una nuova. Se non hai richiesto tu il reset, ignora questa email.",
  "La riunione di condominio è convocata per il giorno 12 gennaio alle ore 18:30 presso la sala parrocchiale, con il seguente ordine del giorno.",
  "Promemoria: scadenza F24 il 16 del mese. Saldo IVA e contributi INPS da versare tramite home banking.",
];

/** Italian as it is written at work: full of English words. */
const ITALIAN_WITH_ENGLISH_WORDS = [
  "Ciao team, il meeting di kickoff per il nuovo brand è confermato. Vi mando il link di Zoom e il brief del marketing con i KPI del funnel. Ricordatevi il feedback entro venerdì, please.",
  "Ti inoltro il report del SEO audit con le keyword e i backlink del sito. Il budget per Google Ads e il remarketing lo vediamo nel prossimo meeting con il team marketing.",
  "Il webinar sul growth hacking inizia tra un'ora! Collegati dal link e prepara le tue domande per la sessione di Q&A con gli speaker.",
  "Marco ha condiviso con te la cartella Drive 'Brand Kit 2027 - Final assets'. Apri la cartella per vedere i file.",
  "Fede mi mandi il logo in vettoriale? Mi serve per il roll-up dello stand, deadline venerdì.",
];

const FOREIGN: [string, string][] = [
  ["en", "Hi Federico, thanks for getting back to me so quickly. I've attached the updated proposal with the changes we discussed on the call. Let me know if you have any questions or need anything else from our side."],
  ["en", "Your order has shipped! Track your package using the link below. Estimated delivery is between Monday and Wednesday next week."],
  ["en", "We noticed a new sign-in to your account from a Windows device. If this was you, you can safely ignore this email."],
  ["en", "Reminder: the Milano office (via Torino 12) will be closed on Monday. Ask Giulia Bianchi or Marco Rossi for badge access."],
  ["de", "Sehr geehrter Herr Morello, vielen Dank für Ihre Anfrage. Anbei erhalten Sie unser Angebot für die gewünschten Leistungen. Für Rückfragen stehen wir Ihnen jederzeit gerne zur Verfügung."],
  ["de", "Hallo Federico, kannst du mir bitte bis Freitag die Unterlagen schicken? Danke und viele Grüße aus München."],
  ["fr", "Bonjour Federico, je vous remercie pour votre message. Vous trouverez ci-joint le devis mis à jour ainsi que les conditions générales. N'hésitez pas à me contacter si vous avez des questions."],
  ["fr", "Votre commande a été expédiée. La livraison est prévue dans deux à trois jours ouvrables."],
  ["es", "Hola Federico, muchas gracias por tu respuesta. Te adjunto el presupuesto actualizado con los cambios que comentamos ayer. Quedo a la espera de tus comentarios para seguir adelante."],
  ["pt", "Olá Federico, obrigado pela sua resposta. Em anexo segue o orçamento atualizado com as alterações que discutimos ontem. Fico a aguardar os seus comentários para avançarmos."],
  ["nl", "Beste Federico, hartelijk dank voor uw bericht. In de bijlage vindt u de bijgewerkte offerte met de wijzigingen die we gisteren hebben besproken. Ik hoor graag van u."],
  ["pl", "Dzień dobry, piszę, aby potwierdzić spotkanie w czwartek o dziesiątej w naszym biurze w Warszawie."],
  ["ru", "Добрый день, пишу, чтобы подтвердить встречу в четверг в десять часов в нашем офисе в Москве."],
  ["ja", "お世話になっております。木曜日の十時に弊社オフィスでの打ち合わせを確認させていただきたく、ご連絡いたしました。"],
  ["zh", "您好，感谢您的来信。附件是我们昨天讨论后更新的报价单，请查收。如有任何问题，请随时与我联系。"],
  ["el", "Καλημέρα σας, σας γράφω για να επιβεβαιώσω τη συνάντηση της Πέμπτης στις δέκα στα γραφεία μας στην Αθήνα."],
  ["ar", "مرحبا، أكتب إليكم لتأكيد الاجتماع يوم الخميس في الساعة العاشرة في مكتبنا في دبي. شكرا جزيلا لكم."],
];

describe("detectLanguage", () => {
  it("recognises Italian mail as Italian, so it is never offered for translation", () => {
    for (const text of [...ITALIAN, ...ITALIAN_WITH_ENGLISH_WORDS]) {
      expect(detectLanguage(text)?.lang, text).toBe("it");
    }
  });

  it("recognises mail in other languages, with enough confidence to offer a translation", () => {
    for (const [lang, text] of FOREIGN) {
      const detected = detectLanguage(text);
      expect(detected?.lang, text).toBe(lang);
      expect(detected?.confidence ?? 0, text).toBeGreaterThanOrEqual(MIN_OFFER_CONFIDENCE);
    }
  });

  it("gives a confidence between 0 and 1, and 1 when the script leaves no doubt", () => {
    const english = detectLanguage(FOREIGN[0]![1]);
    expect(english!.confidence).toBeGreaterThan(0);
    expect(english!.confidence).toBeLessThanOrEqual(1);
    expect(detectLanguage(FOREIGN.find(([lang]) => lang === "ja")![1])!.confidence).toBe(1);
  });

  it("does not judge short text", () => {
    expect(MIN_DETECT_LETTERS).toBe(60);
    expect(detectLanguage("")).toBeNull();
    expect(detectLanguage("   \n ")).toBeNull();
    expect(detectLanguage("Thanks, see you tomorrow!")).toBeNull();
    expect(detectLanguage("Grazie, a domani!")).toBeNull();

    // The same English text, cut just under and just over the limit.
    const firstLetters = (text: string, count: number) => {
      let seen = 0;
      let end = 0;
      while (end < text.length && seen < count) {
        if (/\p{L}/u.test(text[end]!)) seen++;
        end++;
      }
      return text.slice(0, end);
    };
    const english = FOREIGN[0]![1];
    expect(detectLanguage(firstLetters(english, MIN_DETECT_LETTERS - 1))).toBeNull();
    expect(detectLanguage(firstLetters(english, MIN_DETECT_LETTERS))?.lang).toBe("en");
  });

  it("does not count web addresses, e-mail addresses and numbers as text", () => {
    const text =
      "https://example.com/account/settings/notifications/preferences info@example-company.com 123456789 2026-12-23 " +
      "www.example.org/a/very/long/path/that/would/look/like/english/words";
    expect(detectLanguage(text)).toBeNull();
  });

  it("judges the sender's own text, not the message quoted below it", () => {
    const reply = `${ITALIAN[1]}

Il giorno lun 3 mar 2026 alle ore 10:15 John Smith <john@example.com> ha scritto:
> ${FOREIGN[0]![1]}
> ${FOREIGN[1]![1]}
> ${FOREIGN[2]![1]}`;
    expect(detectLanguage(reply)?.lang).toBe("it");
  });

  it("leaves out the signature and the legal notice under it", () => {
    const text = `${ITALIAN[0]}

-- 
Mario Rossi
Head of Customer Success and Business Development, Northern Europe and United Kingdom
This e-mail and any attachments are confidential and intended solely for the addressee. If you have received this message in error please notify the sender immediately and delete it from your system. Any unauthorised use is strictly prohibited.`;
    expect(detectLanguage(text)?.lang).toBe("it");

    const notice = `${ITALIAN[3]}

This message is confidential and intended only for the named recipient. If you are not the intended recipient you must not copy, distribute or take any action in reliance on it. Please notify the sender and delete the message.`;
    expect(detectLanguage(notice)?.lang).toBe("it");
  });
});

describe("stripSignature", () => {
  it("cuts at the signature delimiter and at a mobile signature", () => {
    expect(stripSignature("Ciao a tutti\n--\nMario")).toBe("Ciao a tutti");
    expect(stripSignature("A domani\n\nInviato da iPhone")).toBe("A domani");
    expect(stripSignature("See you\nSent from my iPhone")).toBe("See you");
  });

  it("keeps the text whole when there is no signature, or nothing but one", () => {
    expect(stripSignature("Nessuna firma -- qui")).toBe("Nessuna firma -- qui");
    expect(stripSignature("--\nMario Rossi")).toBe("--\nMario Rossi");
  });
});

describe("detectMessageLanguage", () => {
  it("reads the plain text when there is one, otherwise the HTML", () => {
    expect(detectMessageLanguage({ subject: "Offer", bodyHtml: null, bodyText: FOREIGN[0]![1] })?.lang).toBe("en");
    const html = `<html><head><style>p { color: red; font-family: Arial, Helvetica, sans-serif; }</style></head><body><p>${FOREIGN[4]![1]}</p></body></html>`;
    expect(detectMessageLanguage({ subject: "Angebot", bodyHtml: html, bodyText: null })?.lang).toBe("de");
    expect(detectMessageLanguage({ subject: "Angebot", bodyHtml: html, bodyText: "   " })?.lang).toBe("de");
  });

  it("returns null when the body was not downloaded", () => {
    expect(detectMessageLanguage({ subject: "Hello there", bodyHtml: null, bodyText: null })).toBeNull();
  });

  it("ignores the quoted part of an HTML reply", () => {
    const html = `<div>${ITALIAN[1]}</div><blockquote><p>${FOREIGN[0]![1]}</p><p>${FOREIGN[1]![1]}</p></blockquote>`;
    expect(detectMessageLanguage({ subject: "Re: Proposal", bodyHtml: html, bodyText: null })?.lang).toBe("it");
  });

  it("treats a forwarded message as content", () => {
    const text = `Da vedere.

-----Original Message-----
From: John Smith <john@example.com>
Sent: Monday, March 3, 2026 10:15 AM
To: Mario Rossi
Subject: Proposal

${FOREIGN[0]![1]}`;
    expect(detectMessageLanguage({ subject: "I: Proposal", bodyHtml: null, bodyText: text })?.lang).toBe("en");
    // The same text as a reply: only "Da vedere." is the sender's, too short to judge.
    expect(detectMessageLanguage({ subject: "Re: Proposal", bodyHtml: null, bodyText: text })).toBeNull();
  });
});
