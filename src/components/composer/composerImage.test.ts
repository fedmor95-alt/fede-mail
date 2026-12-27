import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor, createDocument } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";

const { getSetting } = vi.hoisted(() => ({ getSetting: vi.fn() }));
vi.mock("@/services/db/settings", () => ({ getSetting }));

import { ComposerImage, composedHtml, forgetImagePermission } from "./composerImage";

const REMOTE = "https://img.example.com/open.gif?u=1&k=2";
const BODY = `<p>Ciao <img src="${REMOTE.replace("&", "&amp;")}" alt="a > b" width="10"> e <img src="data:image/png;base64,AAAA"></p>`;

let editor: Editor;
/** Every address an image of the page was told to load. */
let loaded: string[];
let stopWatching: () => void;

function open(content = BODY) {
  const element = document.createElement("div");
  document.body.appendChild(element);
  editor = new Editor({
    element,
    extensions: [StarterKit, ComposerImage.configure({ inline: true, allowBase64: true })],
    content,
  });
  return element;
}

beforeEach(() => {
  getSetting.mockResolvedValue("true");
  loaded = [];
  const setAttribute = Element.prototype.setAttribute;
  const attribute = vi.spyOn(Element.prototype, "setAttribute").mockImplementation(function (this: Element, name, value) {
    if (this instanceof HTMLImageElement && name === "src") loaded.push(value);
    return setAttribute.call(this, name, value);
  });
  const real = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")!;
  Object.defineProperty(HTMLImageElement.prototype, "src", {
    ...real,
    set(value: string) {
      loaded.push(value);
      real.set!.call(this, value);
    },
  });
  stopWatching = () => {
    attribute.mockRestore();
    Object.defineProperty(HTMLImageElement.prototype, "src", real);
  };
});

afterEach(() => {
  stopWatching();
  editor.destroy();
  document.body.innerHTML = "";
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the images of a message being written", () => {
  it("are not fetched while remote images are hidden, and leave with the message", async () => {
    const element = open();
    await settle();
    const html = composedHtml(editor);

    expect(loaded.filter((src) => !src.startsWith("data:"))).toEqual([]);
    expect(element.querySelector("img[data-blocked-src]")).not.toBeNull();
    const sent = new DOMParser().parseFromString(html, "text/html").querySelectorAll("img");
    expect([...sent].map((img) => img.getAttribute("src"))).toEqual([REMOTE, "data:image/png;base64,AAAA"]);
    expect(html).not.toContain("data-blocked-src");
    expect(sent[0]?.getAttribute("alt")).toBe("a > b");
  });

  it("are shown when the user does not hide remote images", async () => {
    getSetting.mockResolvedValue("false");
    const element = open();
    await settle();

    const img = element.querySelector("img");
    expect(img?.getAttribute("src")).toBe(REMOTE);
    expect(img?.hasAttribute("data-blocked-src")).toBe(false);
    expect(img?.hasAttribute("title")).toBe(false);
  });

  it("stay hidden when the setting cannot be read", async () => {
    getSetting.mockRejectedValue(new Error("db closed"));
    const element = open();
    await settle();
    expect(element.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("ask again for the next message", async () => {
    open();
    await settle();
    getSetting.mockResolvedValue("false");
    forgetImagePermission(editor);
    editor.commands.setContent(`<p><img src="https://img.example.com/2.png"></p>`);
    await settle();
    expect(loaded).toContain("https://img.example.com/2.png");
  });

  it("keep their address in a text copied and pasted within the editor", () => {
    open();
    const doc = createDocument(`<p><img data-blocked-src="${REMOTE}"></p>`, editor.schema);
    let src: unknown;
    doc.descendants((node) => {
      if (node.type.name === "image") src = node.attrs.src;
    });
    expect(src).toBe(REMOTE);
  });
});
