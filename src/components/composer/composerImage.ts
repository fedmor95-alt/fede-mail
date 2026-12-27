import type { Editor } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import { getSetting } from "@/services/db/settings";

/**
 * The images of a message being written. A quoted message can carry images
 * that live on its sender's server, and loading one tells the sender that the
 * mail was opened: while the user keeps remote images hidden, the editor shows
 * an empty frame in their place. The address stays in the document, so the
 * message that is sent has its images.
 *
 * An `img` element starts loading as soon as it is given its `src`, also when
 * it is only made to write the document out as HTML: what the editor writes
 * has the address in another attribute, which `composedHtml` puts back.
 */

const HELD = "data-blocked-src";

interface ImageStorage {
  /** Whether remote images may be loaded, asked once per message being written. */
  allowed: Promise<boolean> | null;
}

/** Everything that is not carried by the message itself has to be fetched from somewhere. */
function isRemote(src: unknown): src is string {
  return typeof src === "string" && src !== "" && !/^(?:data|cid|blob):/i.test(src.trim());
}

function askAllowed(): Promise<boolean> {
  return getSetting("block_remote_images").then(
    (value) => value === "false",
    () => false,
  );
}

export const ComposerImage = Image.extend<{ inline: boolean; allowBase64: boolean; HTMLAttributes: Record<string, unknown> }, ImageStorage>({
  addStorage() {
    return { allowed: null };
  },

  addAttributes() {
    return {
      ...this.parent?.(),
      src: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute("src") || element.getAttribute(HELD),
        renderHTML: ({ src }: { src?: string | null }) => (isRemote(src) ? { [HELD]: src } : src ? { src } : {}),
      },
    };
  },

  parseHTML() {
    return [{ tag: "img[src]" }, { tag: `img[${HELD}]` }];
  },

  addNodeView() {
    return ({ node, HTMLAttributes }) => {
      const dom = document.createElement("img");
      for (const [name, value] of Object.entries(HTMLAttributes)) {
        if (value !== null && value !== undefined) dom.setAttribute(name, String(value));
      }
      const src: unknown = node.attrs.src;
      if (isRemote(src)) {
        dom.title = "Immagine non caricata per la tua privacy";
        this.storage.allowed ??= askAllowed();
        void this.storage.allowed.then((allowed) => {
          if (!allowed) return;
          if (node.attrs.title) dom.title = String(node.attrs.title);
          else dom.removeAttribute("title");
          dom.removeAttribute(HELD);
          dom.src = src;
        });
      }
      return { dom };
    };
  },
});

/** A new message is in the editor: whether its images may be loaded is asked again. */
export function forgetImagePermission(editor: Editor): void {
  const storage = (editor.storage as unknown as { image?: ImageStorage }).image;
  if (storage) storage.allowed = null;
}

/** The message as it is saved and sent, with every image at its address. */
export function composedHtml(editor: Editor): string {
  const html = editor.getHTML();
  if (!html.includes(HELD)) return html;
  return html.replace(/<img\b(?:"[^"]*"|[^">])*>/g, (tag) => tag.replace(` ${HELD}="`, ' src="'));
}
