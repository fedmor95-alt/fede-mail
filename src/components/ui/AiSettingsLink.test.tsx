import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/router/navigate", () => ({ navigateToSettings: vi.fn() }));

import { navigateToSettings } from "@/router/navigate";
import { AiError, isFixedInAiSettings } from "@/services/ai/errors";
import { AiSettingsLink } from "./AiSettingsLink";

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("AiSettingsLink", () => {
  it("opens the AI settings", () => {
    const onNavigate = vi.fn();
    render(<AiSettingsLink onNavigate={onNavigate} />);
    fireEvent.click(screen.getByRole("button", { name: "Apri le impostazioni AI" }));
    expect(navigateToSettings).toHaveBeenCalledWith("ai");
    expect(onNavigate).toHaveBeenCalled();
  });

  it.each(["/?compose=1", "/?thread=t1&account=a1"])("is not offered in a pop-out window (%s)", (url) => {
    window.history.replaceState(null, "", url);
    const { container } = render(<AiSettingsLink />);
    expect(container).toBeEmptyDOMElement();
  });

  it("goes only with what the settings can put right", () => {
    expect(["NOT_CONFIGURED", "AUTH_ERROR", "MODEL_NOT_FOUND"].every((c) => isFixedInAiSettings(new AiError(c as "AUTH_ERROR")))).toBe(true);
    expect(isFixedInAiSettings(new AiError("NETWORK_ERROR"))).toBe(false);
    expect(isFixedInAiSettings(new Error("x"))).toBe(false);
  });
});
