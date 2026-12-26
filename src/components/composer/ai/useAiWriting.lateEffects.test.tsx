import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { feature } = vi.hoisted(() => ({ feature: { usable: true } }));
vi.mock("@/hooks/useAiFeature", () => ({ useAiFeature: () => feature.usable }));

import { renderWithLateEditorEffects, type LateMoment } from "@/test/lateEditorEffects";
import { AiWriting } from "./aiWritingExtension";
import { AiWritingOverlay } from "./AiWritingOverlay";
import { AiWritingRow } from "./AiWritingRow";
import type { AiWritingServices } from "./engine";
import { QuotedMessage } from "./quotedMessage";
import { useAiWriting, type AiWriting as AiWritingApi } from "./useAiWriting";

/**
 * The AI writing hook on an editor that `useEditor` destroys and replaces
 * during the first mount (see renderWithLateEditorEffects): nothing may
 * touch the destroyed editor, and everything must work on the replacement.
 */

const OWN_TEXT = "Buongiorno, le scrivo per confermare l'appuntamento di giovedì.";

interface Pending {
  args: unknown[];
  resolve: (text: string) => void;
}

let calls: Pending[];
let services: Partial<AiWritingServices>;
/** Every editor the component was rendered with, in order, and the hook's latest value. */
let editors: (Editor | null)[];
let ai: AiWritingApi;

function Harness() {
  const editor = useEditor({
    extensions: [StarterKit.configure({ link: { openOnClick: false } }), QuotedMessage, AiWriting],
    content: `<p>${OWN_TEXT}</p>`,
  });
  ai = useAiWriting(editor, { mode: "new", accountId: "acc-1", thread: null, services });
  if (editors[editors.length - 1] !== editor) editors.push(editor);
  return (
    <div className="relative">
      <AiWritingRow ai={ai} editor={editor} />
      <EditorContent editor={editor} />
      <AiWritingOverlay ai={ai} editor={editor} />
    </div>
  );
}

const liveEditor = () => editors[editors.length - 1] as Editor;

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  feature.usable = true;
  calls = [];
  editors = [];
  services = {
    rewrite: vi.fn(
      (...args: unknown[]) => new Promise<string>((resolve) => calls.push({ args, resolve })),
    ) as unknown as AiWritingServices["rewrite"],
    writingStyle: vi.fn(async () => null),
    prepareWritingStyle: vi.fn(async () => undefined),
  };
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errors.mockRestore();
});

describe.each<LateMoment>(["before-layout-effects", "before-effects"])(
  "useAiWriting when the first editor is destroyed %s",
  (moment) => {
    it("leaves the destroyed editor alone and works on the one that replaces it", async () => {
      const view = renderWithLateEditorEffects(<Harness />, moment);

      // The order of the real app was reproduced: the editor of the first
      // render was destroyed before the effects that close over it ran.
      expect(view.destroyedEarly).toBe(1);
      const first = editors[0] as Editor;
      expect(first.isDestroyed).toBe(true);
      const replacement = liveEditor();
      expect(replacement).not.toBe(first);
      expect(replacement.isDestroyed).toBe(false);
      expect(errors).not.toHaveBeenCalled();

      // The hook is ready on the replacement.
      await waitFor(() => expect(ai.available).toBe(true));
      expect(ai.hasOwnText).toBe(true);
      expect(ai.bar).toBe(replacement.storage.aiWriting.bar);

      // The shortcut inside the editor opens the row.
      let handled: boolean | undefined;
      act(() => {
        handled = replacement.storage.aiWriting.onShortcut?.();
      });
      expect(handled).toBe(true);
      expect(screen.getByTestId("ai-writing-row")).toBeInTheDocument();

      // A job runs on the replacement, and its text lands there.
      act(() => ai.run({ kind: "rewrite", action: "improve", scope: "own" }));
      expect(calls).toHaveLength(1);
      expect(calls[0]?.args[0]).toBe(OWN_TEXT);
      expect(ai.busy).toBe(true);
      await act(async () => {
        calls[0]?.resolve("Buongiorno, confermo l'appuntamento di giovedì.");
        await Promise.resolve();
      });
      await waitFor(() => expect(ai.state.phase).toBe("review"));
      expect(replacement.getText()).toBe("Buongiorno, confermo l'appuntamento di giovedì.");

      // Escape on the text takes it back, as "Annulla" does.
      fireEvent.keyDown(replacement.view.dom, { key: "Escape" });
      expect(ai.state.phase).toBe("idle");
      expect(replacement.getText()).toBe(OWN_TEXT);
      expect(errors).not.toHaveBeenCalled();

      view.unmount();
    });

    it("stops a job and stays quiet when the component goes away", async () => {
      const view = renderWithLateEditorEffects(<Harness />, moment);
      await waitFor(() => expect(ai.available).toBe(true));
      act(() => ai.run({ kind: "rewrite", action: "shorten", scope: "own" }));
      expect(ai.busy).toBe(true);
      const replacement = liveEditor();

      view.unmount();
      // useEditor destroys the editor a moment after its component is gone.
      await waitFor(() => expect(replacement.isDestroyed).toBe(true));
      // The answer arrives for nobody.
      await act(async () => {
        calls[0]?.resolve("Testo arrivato tardi.");
        await Promise.resolve();
      });
      // What the hook handed out is still callable, and does nothing.
      expect(() => {
        ai.settle();
        ai.stop();
        ai.keep();
        ai.discard();
        ai.retry();
        ai.run({ kind: "rewrite", action: "improve", scope: "own" });
      }).not.toThrow();
      expect(calls).toHaveLength(1);
      expect(errors).not.toHaveBeenCalled();
    });
  },
);
