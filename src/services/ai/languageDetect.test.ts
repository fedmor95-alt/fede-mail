import { describe, it, expect } from "vitest";
import {
  detectLanguage,
  detectMessageLanguage,
  languageDistance,
  stripSignature,
  translationAdvice,
  MIN_AGREED_DISTANCE,
  MIN_AUTO_DISTANCE,
  MIN_DETECT_LETTERS,
  MIN_OFFER_CONFIDENCE,
  MIN_OFFER_DISTANCE,
  type DetectedLanguage,
} from "./languageDetect";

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

/** Italian mail that is mostly a list of English product names, job titles, titles of films and games. */
const ITALIAN_FULL_OF_ENGLISH_NAMES = [
  "Ordine Amazon confermato: Logitech MX Master 3S Wireless Mouse, Anker PowerCore Power Bank, USB-C Hub. Arriverà giovedì.",
  "GitHub: [fedmor/app] Pull request #42 merged. Fix build pipeline, update dependencies, bump version. Vedi i dettagli online.",
  "Promemoria webinar: Head of Growth, Chief Marketing Officer e Senior Product Manager parleranno di Customer Success. Inizia alle 15.",
  "Il tuo ordine: Apple AirPods Pro, Samsung Galaxy Watch, Sony WH-1000XM5 Wireless Noise Cancelling Headphones. Consegna prevista domani.",
  "Nuovi episodi su Netflix: Stranger Things, The Crown, Black Mirror, Breaking Bad. Guarda ora con il tuo abbonamento Standard.",
  "Fattura Adobe Creative Cloud All Apps, Microsoft 365 Business Standard, Google Workspace Business Starter. Totale 89 euro.",
  "Spotify Wrapped: i tuoi artisti sono Taylor Swift, The Weeknd, Imagine Dragons, Arctic Monkeys. Ascolta la tua playlist.",
  "Nuovo commento su Figma: Design System Components Library, Landing Page Hero Section, Mobile App Onboarding Flow. Rispondi ora.",
  "Ricevuta Steam: Baldur's Gate, Cyberpunk Phantom Liberty, Red Dead Redemption, Hollow Knight Silksong. Grazie per l'acquisto.",
  "LinkedIn: Marco Rossi è ora Senior Software Engineer presso Google Cloud Platform. Congratulati con lui per il nuovo lavoro.",
  "Slack: nuovo messaggio nel canale general del workspace Marketing Team. Apri Slack per leggere e rispondere al messaggio.",
  "Booking: la tua prenotazione al Grand Hotel Palace Resort and Spa, Deluxe Double Room with Sea View, è confermata.",
  "Kickstarter: il progetto Smart Coffee Maker Pro Wireless Edition ha raggiunto il goal. Spedizione prevista a marzo.",
  "Trello: card Fix login bug spostata in Done, card Update landing page copy assegnata a te nella board Website Redesign.",
];

/** Languages the smaller detector did not know: it named their neighbours instead. */
const FOREIGN_ADDED: [string, string][] = [
  ["da", "Hej Federico, tak for din besked. Jeg sender hermed det opdaterede tilbud med de ændringer, vi talte om i går. Du er velkommen til at kontakte mig, hvis du har spørgsmål."],
  ["no", "Hei Federico, takk for meldingen din. Jeg sender deg det oppdaterte tilbudet med endringene vi snakket om i går. Ta gjerne kontakt hvis du har noen spørsmål."],
  ["fi", "Hei Federico, kiitos viestistäsi. Liitteenä on päivitetty tarjous, jossa on eilen sovitut muutokset. Ota yhteyttä, jos sinulla on kysyttävää."],
  ["ca", "Hola Federico, moltes gràcies pel teu missatge. T'adjunto el pressupost actualitzat amb els canvis que vam comentar ahir. Quedo a l'espera dels teus comentaris."],
  ["sk", "Dobrý deň, píšem vám, aby som potvrdil stretnutie vo štvrtok o desiatej v našej kancelárii v Bratislave. Ďakujem veľmi pekne."],
  ["he", "שלום פדריקו, תודה על ההודעה שלך. מצורפת הצעת המחיר המעודכנת עם השינויים שעליהם דיברנו אתמול. אשמח לשמוע ממך אם יש לך שאלות."],
];

/** Messages of ordinary length: the detector's own scores shrink as a text grows. */
const LONG_ENGLISH =
  "Hi Federico, I hope you are doing well. I wanted to follow up on our conversation from last week about the new website project. We have reviewed the proposal you sent and overall the team is very happy with the direction. There are a few points we would like to discuss in more detail before we sign the contract. First, the timeline: we would need the first version of the home page to be ready by the end of March, because we are planning a product launch in April and the marketing campaign depends on it. Second, the budget: the total is slightly above what we had planned for this quarter, so we would like to understand whether some of the optional items can be moved to a second phase. Third, we would like to know who will be our main contact during the project and how often we will receive updates. Could we schedule a call on Thursday or Friday to go through these points together? Please let me know which time works best for you. Thank you again for your work and for your patience. Best regards, Sarah";
const LONG_SPANISH =
  "Hola Federico, espero que estés bien. Quería hacer un seguimiento de nuestra conversación de la semana pasada sobre el nuevo proyecto del sitio web. Hemos revisado la propuesta que nos enviaste y en general el equipo está muy contento con la dirección. Hay algunos puntos que nos gustaría comentar con más detalle antes de firmar el contrato. Primero, los plazos: necesitaríamos que la primera versión de la página de inicio estuviera lista a finales de marzo, porque estamos planeando un lanzamiento de producto en abril y la campaña de marketing depende de ello.";
const LONG_PORTUGUESE =
  "Olá Federico, espero que esteja bem. Queria dar seguimento à nossa conversa da semana passada sobre o novo projeto do site. Analisámos a proposta que nos enviou e, no geral, a equipa está muito satisfeita com a direção. Há alguns pontos que gostaríamos de discutir com mais detalhe antes de assinarmos o contrato. Primeiro, os prazos: precisaríamos que a primeira versão da página inicial estivesse pronta no final de março, porque estamos a planear um lançamento de produto em abril e a campanha de marketing depende disso.";
const LONG_ITALIAN_ORDER =
  "Ciao Federico, ecco il riepilogo del tuo ordine su Amazon. Hai acquistato: Logitech MX Master 3S Wireless Performance Mouse, Anker PowerCore Slim Portable Charger Power Bank, Apple AirPods Pro with MagSafe Charging Case, Samsung Galaxy Watch Classic Bluetooth Smartwatch, Sony WH-1000XM5 Wireless Noise Cancelling Headphones, Kindle Paperwhite Signature Edition, Bose SoundLink Flex Bluetooth Portable Speaker, SanDisk Extreme Portable SSD, Razer BlackWidow Mechanical Gaming Keyboard, Elgato Stream Deck Classic Live Production Controller. La consegna è prevista tra giovedì e sabato. Puoi seguire la spedizione dalla pagina I miei ordini. Grazie per aver scelto Amazon. Ti consigliamo anche: The Legend of Zelda Tears of the Kingdom, Super Mario Bros Wonder, Nintendo Switch Online Family Membership, Xbox Game Pass Ultimate, PlayStation Plus Premium, Call of Duty Modern Warfare, Red Dead Redemption, Assassin's Creed Shadows Gold Edition.";

const SHORT_ITALIAN = "Buongiorno, le invio in allegato il contratto firmato. Resto in attesa di un suo riscontro.\n\nMario Rossi\nAcme S.r.l.";

/** Notices in English that Italian companies put under every message, with no "--" above them. */
const ENGLISH_NOTICES = [
  "The information contained in this message is confidential and may be legally privileged. If you are not the intended recipient, please notify the sender immediately and delete this message from your system. Any unauthorized use, disclosure or copying is strictly prohibited.",
  "Please consider the environment before printing this email. The contents of this email and any attachments are confidential and intended solely for the use of the individual to whom they are addressed.",
  "The contents of this e-mail are intended for the named addressee only. It contains information that may be confidential. Unless you are the named addressee you may not copy or use it, or disclose it to anyone else.",
  "If you are not the intended recipient of this message, you are hereby notified that any review, dissemination, distribution or duplication of this communication is strictly prohibited. Please contact the sender and destroy all copies.",
  // No known opening: what counts is that the sender's own words come first, in Italian.
  "Acme Ltd is a company registered in England and Wales with company number 1234567. Registered office: 10 Downing Street, London. Emails sent to and from this address may be monitored for quality and security purposes. We accept no liability for viruses or for any loss arising from reliance on the contents of emails. Views expressed are those of the author and not necessarily those of the company.",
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
    expect(detectLanguage(firstLetters(english, MIN_DETECT_LETTERS))).not.toBeNull();
  });

  it("says how far the text is from the other languages", () => {
    const english = detectLanguage(FOREIGN[0]![1])!;
    expect(languageDistance(english, "en")).toBe(0);
    expect(languageDistance(english, "en-GB")).toBe(0);
    expect(languageDistance(english, "it")).toBeGreaterThan(MIN_AUTO_DISTANCE);
    expect(languageDistance(english, "it")).toBeLessThanOrEqual(1);
    // Another script altogether: as far as can be.
    expect(languageDistance(english, "ja")).toBe(1);
    // The confidence is the distance of the nearest other language.
    expect(Math.min(...Object.values(english.distances))).toBe(english.confidence);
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

describe("translationAdvice", () => {
  const advise = (text: string, target = "it") => translationAdvice(detectLanguage(text), target);

  it("offers, names and can start by itself for mail clearly in another language", () => {
    for (const [lang, text] of FOREIGN) {
      expect(advise(text), text).toEqual({ offer: true, sourceLang: lang, auto: true });
    }
  });

  it("offers nothing for mail in the reader's language, or too short to judge", () => {
    for (const text of [...ITALIAN, ...ITALIAN_WITH_ENGLISH_WORDS]) {
      expect(advise(text), text).toEqual({ offer: false, sourceLang: null, auto: false });
    }
    expect(advise("Thanks, see you tomorrow!")).toEqual({ offer: false, sourceLang: null, auto: false });
    expect(advise(FOREIGN[0]![1], "en")).toEqual({ offer: false, sourceLang: null, auto: false });
    expect(advise(ITALIAN[0]!, "en").offer).toBe(true);
  });

  it("never translates by itself Italian mail that lists English product names", () => {
    const offered: string[] = [];
    for (const text of ITALIAN_FULL_OF_ENGLISH_NAMES) {
      const advice = advise(text);
      expect(advice.auto, text).toBe(false);
      if (advice.offer) offered.push(text);
    }
    // The detector calls several of these English or Danish; almost none is far enough from Italian to be offered.
    expect(ITALIAN_FULL_OF_ENGLISH_NAMES.filter((text) => detectLanguage(text)?.lang !== "it").length).toBeGreaterThan(3);
    expect(offered.length).toBeLessThanOrEqual(1);
  });

  it("judges a long message as it judges a short one", () => {
    // Read whole, a text of a thousand letters would look half as far from Italian as its first lines do.
    const whole = detectLanguage(LONG_ENGLISH)!;
    const start = detectLanguage(LONG_ENGLISH.slice(0, 205))!;
    expect(languageDistance(whole, "it")).toBeGreaterThan(MIN_AUTO_DISTANCE);
    expect(languageDistance(whole, "it")).toBeGreaterThan(languageDistance(start, "it") * 0.8);
    expect(whole.confidence).toBeGreaterThan(MIN_OFFER_CONFIDENCE * 2);
    expect(advise(LONG_ENGLISH)).toEqual({ offer: true, sourceLang: "en", auto: true });

    // Languages close to Italian stay close however long the message is: their opening lines settle it.
    expect(advise(LONG_SPANISH)).toEqual({ offer: true, sourceLang: "es", auto: true });
    expect(advise(LONG_PORTUGUESE)).toEqual({ offer: true, sourceLang: "pt", auto: true });

    // An Italian order confirmation, most of it English product names.
    expect(detectLanguage(LONG_ITALIAN_ORDER)?.lang).toBe("en");
    expect(advise(LONG_ITALIAN_ORDER)).toEqual({ offer: false, sourceLang: null, auto: false });
  });

  it("offers nothing for a short Italian message that ends in an English legal notice", () => {
    for (const notice of ENGLISH_NOTICES) {
      const text = `${SHORT_ITALIAN}\n\n${notice}`;
      expect(advise(text), notice).toEqual({ offer: false, sourceLang: null, auto: false });
    }
    // The notice by itself is English: it is the sender's Italian that decides.
    expect(detectLanguage(ENGLISH_NOTICES[4]!)?.lang).toBe("en");
  });

  it("goes by the opening lines when the rest is in another language", () => {
    const detected = detectLanguage(`${SHORT_ITALIAN}\n\n${ENGLISH_NOTICES[4]}`)!;
    expect(detected.lang).toBe("en");
    expect(detected.openingLang).toBe("it");
    // An English message with an Italian notice under it is still offered.
    const reversed = detectLanguage(`${FOREIGN[0]![1]} ${FOREIGN[1]![1]}\n\n${ITALIAN[3]}`)!;
    expect(reversed.openingLang).toBe("en");
    expect(translationAdvice(reversed, "it")).toMatchObject({ offer: true, sourceLang: "en" });
  });

  it("offers a translation for the languages added to the detector, without giving them a neighbour's name", () => {
    for (const [lang, text] of FOREIGN_ADDED) {
      const advice = advise(text);
      expect(advice.offer, text).toBe(true);
      // Danish and Norwegian, Catalan and Spanish look alike: when unsure the language is not named.
      expect([lang, null], text).toContain(advice.sourceLang);
    }
    expect(advise(FOREIGN_ADDED.find(([lang]) => lang === "he")![1])).toEqual({ offer: true, sourceLang: "he", auto: true });
    expect(advise(FOREIGN_ADDED.find(([lang]) => lang === "fi")![1]).sourceLang).toBe("fi");
    expect(advise(FOREIGN_ADDED.find(([lang]) => lang === "da")![1]).sourceLang).toBe("da");
  });

  it("applies its three thresholds", () => {
    const detected = (confidence: number, toItalian: number, openingLang: string | null = null): DetectedLanguage => ({
      lang: "en",
      confidence,
      distances: { it: toItalian },
      openingLang,
    });
    expect(MIN_OFFER_DISTANCE).toBeLessThan(MIN_AUTO_DISTANCE);
    expect(translationAdvice(detected(0.3, MIN_OFFER_DISTANCE - 0.001), "it").offer).toBe(false);
    expect(translationAdvice(detected(0.3, MIN_OFFER_DISTANCE), "it")).toEqual({ offer: true, sourceLang: "en", auto: false });
    expect(translationAdvice(detected(0.3, MIN_AUTO_DISTANCE), "it")).toEqual({ offer: true, sourceLang: "en", auto: true });
    // Foreign beyond doubt, but which language is unsure: offered without a name, never started by itself.
    expect(translationAdvice(detected(MIN_OFFER_CONFIDENCE - 0.001, 0.5), "it")).toEqual({
      offer: true,
      sourceLang: null,
      auto: false,
    });
    expect(translationAdvice(detected(0.3, 0.5, "it"), "it").offer).toBe(false);
    expect(translationAdvice(null, "it").offer).toBe(false);

    // The opening lines agree with the whole text: a language close to the reader's needs less.
    expect(MIN_AGREED_DISTANCE).toBeLessThan(MIN_OFFER_DISTANCE);
    expect(translationAdvice(detected(0.3, MIN_AGREED_DISTANCE, "en"), "it")).toEqual({ offer: true, sourceLang: "en", auto: true });
    expect(translationAdvice(detected(0.3, MIN_AGREED_DISTANCE - 0.001, "en"), "it").offer).toBe(false);
    // An opening in a third language proves nothing.
    expect(translationAdvice(detected(0.3, MIN_AGREED_DISTANCE, "nl"), "it").offer).toBe(false);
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
  it("reads the HTML when there is one, otherwise the plain text", () => {
    expect(detectMessageLanguage({ subject: "Offer", bodyHtml: null, bodyText: FOREIGN[0]![1] })?.lang).toBe("en");
    expect(detectMessageLanguage({ subject: "Offer", bodyHtml: "  ", bodyText: FOREIGN[0]![1] })?.lang).toBe("en");
    const html = `<html><head><style>p { color: red; font-family: Arial, Helvetica, sans-serif; }</style></head><body><p>${FOREIGN[4]![1]}</p></body></html>`;
    expect(detectMessageLanguage({ subject: "Angebot", bodyHtml: html, bodyText: null })?.lang).toBe("de");
    expect(detectMessageLanguage({ subject: "Angebot", bodyHtml: html, bodyText: "   " })?.lang).toBe("de");
  });

  it("judges the body that is shown and translated when the two parts are in different languages", () => {
    // A newsletter: the HTML part is the message, the text part only says how to read it.
    const englishHtml = `<div><p>${FOREIGN[0]![1]}</p><p>${FOREIGN[1]![1]}</p></div>`;
    const italianText =
      "Per visualizzare correttamente questo messaggio apri la versione web con il tuo programma di posta, oppure copia il collegamento qui sotto nel browser.";
    expect(detectLanguage(italianText)?.lang).toBe("it");
    expect(detectMessageLanguage({ subject: "News", bodyHtml: englishHtml, bodyText: italianText })?.lang).toBe("en");

    // The other way round: an Italian message whose text part is an English stub must not be offered.
    const italianHtml = `<div><p>${ITALIAN[0]}</p><p>${ITALIAN[2]}</p></div>`;
    const englishText =
      "To view this email as a web page, open the online version with your browser. This message was sent in HTML format and your mail program does not display it.";
    expect(detectLanguage(englishText)?.lang).toBe("en");
    const detected = detectMessageLanguage({ subject: "Fattura", bodyHtml: italianHtml, bodyText: englishText });
    expect(detected?.lang).toBe("it");
    expect(translationAdvice(detected, "it").offer).toBe(false);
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
