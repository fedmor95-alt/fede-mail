import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";

const { usable, featureListeners, configListeners, prefListeners, isAiFeatureUsable, getTranslationPrefs } = vi.hoisted(() => ({
  usable: { value: true },
  featureListeners: new Set<() => void>(),
  configListeners: new Set<() => void>(),
  prefListeners: new Set<() => void>(),
  isAiFeatureUsable: vi.fn(),
  getTranslationPrefs: vi.fn(),
}));

vi.mock("@/services/ai/features", () => ({
  isAiFeatureUsable,
  onAiFeaturesChanged: (listener: () => void) => {
    featureListeners.add(listener);
    return () => featureListeners.delete(listener);
  },
}));
vi.mock("@/services/ai/configEvents", () => ({
  onAiConfigChanged: (listener: () => void) => {
    configListeners.add(listener);
    return () => configListeners.delete(listener);
  },
}));
vi.mock("@/services/ai/translationPrefs", () => ({
  getTranslationPrefs,
  onTranslationPrefsChanged: (listener: () => void) => {
    prefListeners.add(listener);
    return () => prefListeners.delete(listener);
  },
}));

import {
  refreshTranslationUsable,
  resetTranslationShared,
  useTranslationPrefs,
  useTranslationUsable,
} from "./translationShared";

function Probe({ id, wantPrefs = true }: { id: number; wantPrefs?: boolean }) {
  const isUsable = useTranslationUsable();
  const prefs = useTranslationPrefs(isUsable && wantPrefs);
  return (
    <div data-testid={`probe-${id}`}>
      {isUsable ? "on" : "off"}/{prefs ? prefs.target : "-"}
    </div>
  );
}

const fire = (listeners: Set<() => void>) =>
  act(async () => {
    for (const listener of [...listeners]) listener();
  });

beforeEach(() => {
  vi.clearAllMocks();
  resetTranslationShared();
  usable.value = true;
  isAiFeatureUsable.mockImplementation(async () => usable.value);
  getTranslationPrefs.mockResolvedValue({ target: "it", always: [], never: [] });
});

describe("what the messages of a window share about translation", () => {
  it("asks once for all of them", async () => {
    render(
      <>
        {Array.from({ length: 40 }, (_, id) => (
          <Probe key={id} id={id} />
        ))}
      </>,
    );

    expect(screen.getByTestId("probe-0")).toHaveTextContent("off/-");
    await waitFor(() => expect(screen.getByTestId("probe-39")).toHaveTextContent("on/it"));
    expect(screen.getByTestId("probe-0")).toHaveTextContent("on/it");
    expect(isAiFeatureUsable).toHaveBeenCalledTimes(1);
    expect(isAiFeatureUsable).toHaveBeenCalledWith("translation");
    expect(getTranslationPrefs).toHaveBeenCalledTimes(1);
  });

  it("does not read the preferences while nobody needs them", async () => {
    render(<Probe id={1} wantPrefs={false} />);
    await waitFor(() => expect(screen.getByTestId("probe-1")).toHaveTextContent("on/-"));
    expect(getTranslationPrefs).not.toHaveBeenCalled();

    usable.value = false;
    resetTranslationShared();
    render(<Probe id={2} />);
    await act(async () => {});
    expect(screen.getByTestId("probe-2")).toHaveTextContent("off/-");
    expect(getTranslationPrefs).not.toHaveBeenCalled();
  });

  it("checks again when a switch or an account changes, and when the window is used again", async () => {
    render(<Probe id={1} />);
    await waitFor(() => expect(screen.getByTestId("probe-1")).toHaveTextContent("on/it"));

    usable.value = false;
    await fire(featureListeners);
    expect(screen.getByTestId("probe-1")).toHaveTextContent("off/-");

    usable.value = true;
    await fire(configListeners);
    expect(screen.getByTestId("probe-1")).toHaveTextContent("on/it");

    // Changed from another window: no notice arrives, the next focus finds out.
    usable.value = false;
    getTranslationPrefs.mockResolvedValue({ target: "en", always: [], never: [] });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(screen.getByTestId("probe-1")).toHaveTextContent("off/-");
    usable.value = true;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(screen.getByTestId("probe-1")).toHaveTextContent("on/en");
  });

  it("follows the preferences as they change", async () => {
    render(<Probe id={1} />);
    await waitFor(() => expect(screen.getByTestId("probe-1")).toHaveTextContent("on/it"));

    getTranslationPrefs.mockResolvedValue({ target: "fr", always: [], never: [] });
    await fire(prefListeners);

    expect(screen.getByTestId("probe-1")).toHaveTextContent("on/fr");
  });

  it("takes the feature for off when the check fails, and keeps the last preferences when they cannot be read", async () => {
    render(<Probe id={1} />);
    await waitFor(() => expect(screen.getByTestId("probe-1")).toHaveTextContent("on/it"));

    getTranslationPrefs.mockRejectedValue(new Error("database is locked"));
    await fire(prefListeners);
    expect(screen.getByTestId("probe-1")).toHaveTextContent("on/it");

    isAiFeatureUsable.mockRejectedValue(new Error("database is locked"));
    await fire(featureListeners);
    expect(screen.getByTestId("probe-1")).toHaveTextContent("off/-");
  });

  it("answers with the current state when asked to check now", async () => {
    render(<Probe id={1} />);
    await waitFor(() => expect(screen.getByTestId("probe-1")).toHaveTextContent("on/it"));

    usable.value = false;
    let answer: boolean | undefined;
    await act(async () => {
      answer = await refreshTranslationUsable();
    });

    expect(answer).toBe(false);
    expect(screen.getByTestId("probe-1")).toHaveTextContent("off/-");
  });

  it("is not fooled by an older check that answers late", async () => {
    let answerFirst: (value: boolean) => void = () => {};
    isAiFeatureUsable.mockImplementationOnce(() => new Promise<boolean>((resolve) => (answerFirst = resolve)));
    render(<Probe id={1} />);
    await act(async () => {});

    usable.value = false;
    await fire(featureListeners);
    await act(async () => {
      answerFirst(true);
    });

    expect(screen.getByTestId("probe-1")).toHaveTextContent("off/-");
  });
});
