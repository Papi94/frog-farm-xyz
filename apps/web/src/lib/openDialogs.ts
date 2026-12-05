import { useSyncExternalStore } from "react";

/**
 * Registry of mounted dialogs. The shared Modal registers itself while open so app-level auto-open logic, such as
 * the test funds modal, can wait until every other dialog has closed instead of stacking over it.
 */
const openDialogs = new Map<symbol, string>();
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((listener) => listener());
}

/** Marks one dialog of `kind` as open and returns the cleanup that marks it closed. */
export function registerOpenDialog(kind = "dialog"): () => void {
  const id = Symbol(kind);
  openDialogs.set(id, kind);
  notify();
  return () => {
    if (openDialogs.delete(id)) notify();
  };
}

/** Number of open dialogs, not counting dialogs of `exceptKind`. */
export function countOpenDialogs(exceptKind?: string): number {
  let count = 0;
  for (const kind of openDialogs.values()) {
    if (kind !== exceptKind) count += 1;
  }
  return count;
}

export function subscribeOpenDialogs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Live count of open dialogs other than `exceptKind`. Always 0 during server rendering. */
export function useOpenDialogCount(exceptKind?: string): number {
  return useSyncExternalStore(
    subscribeOpenDialogs,
    () => countOpenDialogs(exceptKind),
    () => 0,
  );
}
