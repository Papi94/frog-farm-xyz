/**
 * Frog Farm icons. The 14 custom symbols come from the shared sprite public/art/icons/frog-farm.svg (24 px grid,
 * 1.6 px stroke). The remaining utility glyphs are the prototype's core set, drawn inline on the same grid.
 */

const SPRITE = "/art/icons/frog-farm.svg";

export const CUSTOM_ICONS = [
  "field",
  "permit",
  "farmer",
  "gate",
  "barn",
  "journal",
  "crate",
  "sprout",
  "tools",
  "shield",
  "search",
  "leaf",
  "ticket",
  "copy",
] as const;

const ALIASES: Record<string, (typeof CUSTOM_ICONS)[number]> = { grid: "field", layers: "field", book: "journal", seed: "sprout" };

const CORE: Record<string, string> = {
  wallet: "M20 8V5H5a3 3 0 0 0 0 6h15v9H5a3 3 0 0 1-3-3V8M20 11h-5v5h5M16 13.5h.01",
  activity: "M3 12h4l3-7 4 14 3-7h4",
  plus: "M12 5v14M5 12h14",
  clover: "M12 12C3 12 4 4 9 5c2 0 3 3 3 4 0-1 1-4 3-4 5-1 6 7-3 7 6 0 7 5 3 6-2 0-3-2-3-4 0 2-1 4-3 4-4-1-3-6 3-6Zm0 2c0 4-1 6-3 7",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  close: "m6 6 12 12M6 18 18 6",
  check: "m5 12 4 4L19 6",
  chevron: "m8 4 8 8-8 8",
  lock: "M5 10h14v11H5zM8 10V6a4 4 0 0 1 8 0v4M12 14v3",
  menu: "M4 6h16M4 12h16M4 18h16",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 7v5l4 2",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 1v2m0 18v2M1 12h2m18 0h2M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2",
  moon: "M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z",
  upload: "M12 16V3m-5 5 5-5 5 5M4 15v6h16v-6",
  alert: "m12 3 10 17H2L12 3ZM12 9v5m0 3v.1",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12ZM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z",
  settings:
    "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM10 3h4l.5 2.5 2 1 2.5-1 2 3.5-2 1.5v2l2 1.5-2 3.5-2.5-1-2 1L14 21h-4l-.5-2.5-2-1-2.5 1-2-3.5 2-1.5v-2l-2-1.5 2-3.5 2.5 1 2-1Z",
  external: "M14 4h6v6M20 4 10 14M18 14v6H4V6h6",
};

export type IconName = (typeof CUSTOM_ICONS)[number] | keyof typeof CORE | keyof typeof ALIASES;

export function Icon({ name, className = "" }: { name: IconName | string; className?: string }) {
  const custom = (CUSTOM_ICONS as readonly string[]).includes(name) ? name : ALIASES[name];
  const common = {
    className: `icon${custom ? " pf-icon" : ""}${className ? ` ${className}` : ""}`,
    width: 24,
    height: 24,
    viewBox: "0 0 24 24",
    "aria-hidden": true,
  } as const;
  if (custom) {
    return (
      <svg {...common}>
        <use href={`${SPRITE}#${custom}`} />
      </svg>
    );
  }
  return (
    <svg {...common} fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
      <path d={CORE[name] ?? CORE.plus} />
    </svg>
  );
}
