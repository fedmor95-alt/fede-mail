import type { ComposerState } from "@/stores/composerStore";

type WindowMessage = Partial<
  Pick<
    ComposerState,
    | "mode"
    | "to"
    | "cc"
    | "bcc"
    | "subject"
    | "threadId"
    | "threadAccountId"
    | "inReplyToMessageId"
    | "draftId"
    | "fromEmail"
    | "bodyHtml"
  >
>;

/** Opens a message in a window of its own. */
export async function openComposerWindow(message: WindowMessage = {}): Promise<void> {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const params = new URLSearchParams();
  params.set("compose", "true");
  params.set("mode", message.mode ?? "new");
  if (message.to?.length) params.set("to", message.to.join(","));
  if (message.cc?.length) params.set("cc", message.cc.join(","));
  if (message.bcc?.length) params.set("bcc", message.bcc.join(","));
  if (message.subject) params.set("subject", message.subject);
  if (message.threadId) params.set("threadId", message.threadId);
  if (message.threadAccountId) params.set("threadAccountId", message.threadAccountId);
  if (message.inReplyToMessageId) params.set("inReplyToMessageId", message.inReplyToMessageId);
  if (message.draftId) params.set("draftId", message.draftId);
  if (message.fromEmail) params.set("fromEmail", message.fromEmail);
  // Encode body as base64 to safely pass HTML
  if (message.bodyHtml) params.set("body", btoa(unescape(encodeURIComponent(message.bodyHtml))));

  new WebviewWindow(`compose-${Date.now()}`, {
    url: `index.html?${params.toString()}`,
    title: message.subject || "Nuovo messaggio",
    width: 700,
    height: 650,
    center: true,
  });
}
