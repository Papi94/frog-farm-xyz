export interface ScreenRoute {
  path: string;
  title: string;
  description: string;
  icon: string;
}

/** Every screen, for the screen search (Cmd/Ctrl+K). Plain meaning leads; farm word is flavour. */
export const SCREENS: readonly ScreenRoute[] = [
  { path: "/", title: "Farms (Home)", description: "Your farm is your own vault—view vaults, balances, and permissions.", icon: "leaf" },
  { path: "/vault", title: "Vault · your funds", description: "The Barn: deposit, balances, trading permissions, Farmhand, and activity.", icon: "layers" },
  { path: "/deploy", title: "Create vault (plant farm)", description: "Deploy a new personal FrogVault, or add an existing factory-verified vault.", icon: "plus" },
  { path: "/withdraw", title: "Withdraw funds", description: "Harvest to wallet: move tokens back to your wallet, plus advanced owner calls.", icon: "wallet" },
  { path: "/farmhands", title: "Farmhands · trading agents", description: "The Crew: browse automated trading agents or bring your own operator.", icon: "seed" },
  { path: "/permissions", title: "Permissions", description: "Contract desk: hire a Farmhand with per-trade caps, budgets, rate limits, and expiry.", icon: "shield" },
  { path: "/revoke", title: "Revoke permissions", description: "Stop-Work Gate: permanently revoke active permissions or look up older IDs.", icon: "lock" },
  { path: "/activity", title: "Activity · trade history", description: "Farm Ledger: verified on-chain trades, deposits, withdrawals, and permission changes.", icon: "book" },
  { path: "/configure", title: "Trading instructions", description: "Off-chain Farmhand parameters, kept separate from on-chain permissions.", icon: "tools" },
  { path: "/adapters", title: "Swap adapters", description: "Tool Shed: DEX swap adapters, routes, and Price Guard details.", icon: "tools" },
  { path: "/settings", title: "Settings & networks", description: "Tool Shed: display preferences, motion, and live network contracts.", icon: "settings" },
  { path: "/connect", title: "Wallet & network", description: "Connect an injected browser wallet and choose a supported network.", icon: "wallet" },
  { path: "/docs", title: "Field guide · Docs", description: "Plain guides to vaults, Farmhands, signed permits, and the price check.", icon: "book" },
  { path: "/farm", title: "All farms (vaults)", description: "Meadow and list view of every vault your wallet owns.", icon: "grid" },
];

export const visibleScreens = SCREENS;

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
];
