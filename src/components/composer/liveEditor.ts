import type { Editor } from "@tiptap/core";

/**
 * The editor when it can be used, otherwise null.
 *
 * `useEditor` can hand out an editor that is not null but was destroyed: at
 * a component's first mount it builds one while rendering and destroys it a
 * millisecond later if the effects have not run by then (a second one then
 * takes its place), and it destroys the editor a moment after the component
 * is gone. A destroyed editor has no schema, commands or view: `getHTML()`,
 * `getText()`, `commands`, `storage.x` and `view.dom` all throw on it
 * (`chain()` and `isActive()` do not: they do nothing).
 *
 * Every effect, timer and asynchronous continuation that reaches for the
 * editor goes through this, and reads the editor from a ref when it may run
 * after the render that created it.
 */
export function liveEditor<T extends Editor>(editor: T | null | undefined): T | null {
  return editor && !editor.isDestroyed ? editor : null;
}
