import { features } from "./features";

export interface ScreenRoute {
  path: string;
  title: string;
  description: string;
  icon: string;
  /** Style tile, component workshop and screen index: only with NEXT_PUBLIC_SHOW_DESIGN_ROUTES=true. */
  design?: boolean;
}

/** Every screen, for the screen search (Cmd/Ctrl+K) and the screen index. */
export const SCREENS: readonly ScreenRoute[] = [
  { path: "/", title: "Landing page", description: "The farm story, crew and ownership boundary.", icon: "leaf" },
  { path: "/connect", title: "Connect & first field", description: "Owner wallet, network choice and the empty farm.", icon: "wallet" },
  { path: "/deploy", title: "Create or add a vault", description: "Factory deployment, or add a factory-verified vault by address.", icon: "plus" },
  { path: "/farm", title: "The farm map", description: "Your fields, their Farmhands, balances and permission health.", icon: "grid" },
  { path: "/vault", title: "Vault detail", description: "Balances, grants with spend and rate limits, Farmhand and activity.", icon: "layers" },
  { path: "/farmhands", title: "Meet the Farmhands", description: "Blue Chip on Base and Hopper on the Hedera testnet demo.", icon: "seed" },
  { path: "/configure", title: "Working instructions", description: "Schema-driven parameters, kept separate from permissions.", icon: "tools" },
  { path: "/permissions", title: "Permissions", description: "Work permits, token whitelist, rate limits and exact transaction review.", icon: "shield" },
  { path: "/revoke", title: "Revoke permissions", description: "Revoke selected grants, including older grants by id.", icon: "lock" },
  { path: "/adapters", title: "The tool shed", description: "Typed adapters: v3 paths, exact v4 PoolKeys, and pending reviews.", icon: "tools" },
  { path: "/activity", title: "The farm journal", description: "On-chain swaps, grants, rate limits, revocations and owner calls.", icon: "book" },
  { path: "/withdraw", title: "Owner controls", description: "Withdraw, and the advanced owner-call panel.", icon: "wallet" },
  { path: "/settings", title: "Farm settings", description: "Display preferences and explicit chain configuration.", icon: "settings" },
  { path: "/states", title: "Interface states", description: "Loading, empty, error and transaction feedback.", icon: "activity" },
  { path: "/index", title: "Screen index", description: "Every screen in one place.", icon: "grid", design: true },
  { path: "/components", title: "Component workshop", description: "The shared component kit with real props.", icon: "crate", design: true },
  { path: "/style", title: "Style tile", description: "Palette, typography, spacing and control states.", icon: "sun", design: true },
];

export const visibleScreens = SCREENS.filter((s) => !s.design || features.showDesignRoutes);

export function findScreens(query: string, screens: readonly ScreenRoute[] = visibleScreens): ScreenRoute[] {
  const term = query.trim().toLowerCase();
  if (!term) return [...screens];
  return screens
    .filter((screen) => `${screen.title} ${screen.description} ${screen.path}`.toLowerCase().includes(term))
    .sort((a, b) => Number(b.title.toLowerCase() === term) - Number(a.title.toLowerCase() === term));
}

export const NAV_GROUPS: { title: string; items: { path: string; label: string; icon: string; also?: string[] }[] }[] = [
  {
    title: "Your farm",
    items: [
      { path: "/farm", label: "Farm map", icon: "grid" },
      { path: "/vault", label: "Vault detail", icon: "layers" },
      { path: "/farmhands", label: "Farmhands", icon: "seed", also: ["/configure"] },
      { path: "/activity", label: "Activity", icon: "book" },
    ],
  },
  {
    title: "Owner controls",
    items: [
      { path: "/permissions", label: "Permissions", icon: "shield", also: ["/revoke"] },
      { path: "/adapters", label: "Adapters", icon: "tools" },
      { path: "/withdraw", label: "Withdraw", icon: "wallet" },
      { path: "/settings", label: "Settings", icon: "settings" },
    ],
  },
  {
    title: "Field guide",
    items: [
      { path: "/states", label: "Interface states", icon: "activity" },
      ...(features.showDesignRoutes
        ? [
            { path: "/index", label: "All screens", icon: "grid" },
            { path: "/components", label: "Components", icon: "crate" },
            { path: "/style", label: "Style tile", icon: "sun" },
          ]
        : []),
    ],
  },
];
