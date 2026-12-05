/** A target is only needed when native Tab would leave the dialog. */
export function dialogTabTarget<T>(
  items: readonly T[], focused: T, dialog: T, focusInside: boolean, backwards: boolean,
): T | undefined {
  const first = items[0];
  const last = items.at(-1);
  if (!focusInside) return backwards ? last : first;
  if (backwards && (focused === first || focused === dialog)) return last;
  if (!backwards && focused === last) return first;
  return undefined;
}

/** True when reduced motion is enabled in Frog Farm settings or OS accessibility preferences. */
export function prefersReducedMotion(): boolean {
  if (typeof document !== "undefined" && document.body?.classList.contains("reduce-motion")) {
    return true;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

export interface ScrollableFocusable {
  scrollIntoView?: (options?: ScrollIntoViewOptions) => void;
  focus?: (options?: FocusOptions) => void;
}

/** Scrolls a focusable region into view (respecting reduced motion) and moves focus onto it. */
export function scrollAndFocusElement(el: ScrollableFocusable | null | undefined): boolean {
  if (!el) return false;
  el.scrollIntoView?.({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
  el.focus?.({ preventScroll: true });
  return true;
}
