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
