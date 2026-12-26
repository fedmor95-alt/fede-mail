import { useInsertionEffect, useLayoutEffect, type ReactElement, type ReactNode } from "react";
import { render, type RenderResult } from "@testing-library/react";
import { vi } from "vitest";

/**
 * Renders a component the way the real app does the first time a heavy,
 * lazily loaded editor is put on screen.
 *
 * `useEditor` (@tiptap/react) builds the editor while the component renders
 * and destroys it 1 ms later unless the component's effects have run by
 * then. In the app they sometimes have not: the first editor is destroyed
 * (non-null, but with no schema, commands or view), the effects then run
 * with that editor still in their closures, and only afterwards `useEditor`
 * builds the replacement and the component renders again with it.
 *
 * jsdom tests never see that order by themselves: `act()` runs the effects
 * at once. Here the 1 ms timer of the real `useEditor` is held back and
 * fired at the chosen moment of the first commit:
 * - "before-layout-effects": the render took longer than 1 ms to be committed;
 * - "before-effects": the layout effects ran in time, the others did not.
 */
export type LateMoment = "before-layout-effects" | "before-effects";

interface HeldTimer {
  id: ReturnType<typeof setTimeout>;
  run: () => void;
}

function Late({ moment, fire, children }: { moment: LateMoment; fire: () => void; children: ReactNode }) {
  // Insertion effects run before every layout effect of the commit.
  useInsertionEffect(() => {
    if (moment === "before-layout-effects") fire();
  }, [moment, fire]);
  // A parent's layout effect runs after its children's, and before any other effect.
  useLayoutEffect(() => {
    if (moment === "before-effects") fire();
  }, [moment, fire]);
  return children;
}

export interface LateRender extends RenderResult {
  /** How many editors were destroyed before their component's effects ran. */
  destroyedEarly: number;
}

export function renderWithLateEditorEffects(ui: ReactElement, moment: LateMoment): LateRender {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const held: HeldTimer[] = [];
  let holding = true;
  let destroyedEarly = 0;

  const setSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: () => void,
    delay?: number,
    ...rest: unknown[]
  ) => {
    // The only 1 ms timer set while a component renders is useEditor's.
    if (holding && delay === 1 && typeof handler === "function") {
      const id = realSetTimeout(() => {}, 0);
      held.push({ id, run: handler });
      return id;
    }
    return (realSetTimeout as unknown as (...args: unknown[]) => ReturnType<typeof setTimeout>)(handler, delay, ...rest);
  }) as typeof setTimeout);
  const clearSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((id?: ReturnType<typeof setTimeout>) => {
    const at = held.findIndex((timer) => timer.id === id);
    if (at !== -1) held.splice(at, 1);
    realClearTimeout(id);
  }) as typeof clearTimeout);

  const fire = () => {
    if (!holding) return;
    holding = false;
    for (const timer of held.splice(0)) {
      timer.run();
      destroyedEarly++;
    }
  };

  try {
    const result = render(
      <Late moment={moment} fire={fire}>
        {ui}
      </Late>,
    );
    return Object.assign(result, {
      get destroyedEarly() {
        return destroyedEarly;
      },
    });
  } finally {
    holding = false;
    setSpy.mockRestore();
    clearSpy.mockRestore();
  }
}
