import { describe, expect, it, vi } from "vitest";
import { dialogTabTarget, prefersReducedMotion, scrollAndFocusElement } from "./dialogFocus";

function withMotionEnv<T>(
  opts: { bodyReduceMotion?: boolean; mediaMatches?: boolean },
  fn: () => T,
): T {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const bodyClasses = new Set<string>(opts.bodyReduceMotion ? ["reduce-motion"] : []);
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { body: { classList: { contains: (name: string) => bodyClasses.has(name) } } },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      matchMedia: (query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)" && Boolean(opts.mediaMatches),
      }),
    },
  });
  try {
    return fn();
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: prevDoc });
    Object.defineProperty(globalThis, "window", { configurable: true, value: prevWin });
  }
}

describe("dialog keyboard focus", () => {
  const stops = ["close", "preview", "sign"];
  it("wraps Tab and Shift+Tab at the ends, including from the initial container", () => {
    expect(dialogTabTarget(stops, "sign", "dialog", true, false)).toBe("close");
    expect(dialogTabTarget(stops, "close", "dialog", true, true)).toBe("sign");
    expect(dialogTabTarget(stops, "dialog", "dialog", true, true)).toBe("sign");
    expect(dialogTabTarget(stops, "preview", "dialog", true, false)).toBeUndefined();
  });
  it("recovers when an asynchronously disabled control leaves focus outside", () => {
    expect(dialogTabTarget(stops, "body", "dialog", false, false)).toBe("close");
    expect(dialogTabTarget(stops, "body", "dialog", false, true)).toBe("sign");
    expect(dialogTabTarget([], "body", "dialog", false, false)).toBeUndefined();
  });
});

describe("reduced motion and scroll-focus helpers", () => {
  it("detects both the Frog Farm reduce-motion body class and OS prefers-reduced-motion media query", () => {
    expect(withMotionEnv({ bodyReduceMotion: false, mediaMatches: false }, () => prefersReducedMotion())).toBe(false);
    expect(withMotionEnv({ bodyReduceMotion: true, mediaMatches: false }, () => prefersReducedMotion())).toBe(true);
    expect(withMotionEnv({ bodyReduceMotion: false, mediaMatches: true }, () => prefersReducedMotion())).toBe(true);
  });

  it("scrolls with smooth or auto behavior according to reduced motion and focuses without double scrolling", () => {
    const scrollIntoView = vi.fn();
    const focus = vi.fn();
    const panel = { scrollIntoView, focus };

    expect(scrollAndFocusElement(null)).toBe(false);

    withMotionEnv({ bodyReduceMotion: false, mediaMatches: false }, () => {
      expect(scrollAndFocusElement(panel)).toBe(true);
    });
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: "smooth", block: "start" });
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });

    withMotionEnv({ bodyReduceMotion: true, mediaMatches: false }, () => {
      expect(scrollAndFocusElement(panel)).toBe(true);
    });
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: "auto", block: "start" });
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });

    withMotionEnv({ bodyReduceMotion: false, mediaMatches: true }, () => {
      expect(scrollAndFocusElement(panel)).toBe(true);
    });
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: "auto", block: "start" });
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
  });
});
