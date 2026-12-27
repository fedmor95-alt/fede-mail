import { escapeHtml, sanitizeHtml } from "./sanitize";

/** What a quotation needs of the message it quotes. */
export interface QuotedSource {
  from_name: string | null;
  from_address: string | null;
  date: string | number;
  body_html: string | null;
  body_text: string | null;
}

function quotedBody(msg: QuotedSource): string {
  return msg.body_html ? sanitizeHtml(msg.body_html) : escapeHtml(msg.body_text ?? "");
}

/** The message being answered, as it goes under the reply. */
export function buildQuote(msg: QuotedSource): string {
  const date = new Date(msg.date).toLocaleString();
  const from = msg.from_name
    ? `${escapeHtml(msg.from_name)} &lt;${escapeHtml(msg.from_address ?? "")}&gt;`
    : escapeHtml(msg.from_address ?? "Sconosciuto");
  return `<br><br><div style="border-left:2px solid #ccc;padding-left:12px;margin-left:0;color:#666">Il ${date}, ${from} ha scritto:<br>${quotedBody(msg)}</div>`;
}

/** The message being forwarded, with its headings. */
export function buildForwardQuote(msg: QuotedSource & { subject: string | null; to_addresses: string | null }): string {
  const date = new Date(msg.date).toLocaleString();
  return `<br><br>---------- Messaggio inoltrato ---------<br>Da: ${escapeHtml(msg.from_name ?? "")} &lt;${escapeHtml(msg.from_address ?? "")}&gt;<br>Data: ${date}<br>Oggetto: ${escapeHtml(msg.subject ?? "")}<br>A: ${escapeHtml(msg.to_addresses ?? "")}<br><br>${quotedBody(msg)}`;
}
