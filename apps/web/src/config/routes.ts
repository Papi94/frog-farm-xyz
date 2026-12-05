export interface ScreenRoute {
  path: string;
  title: string;
  description: string;
  icon: string;
}

/** Every screen, for the screen search (Cmd/Ctrl+K). Plain meaning leads; farm word is flavour. */
export const SCREENS: readonly ScreenRoute[] = [
  { path: "/agents", title: "Agents · bring your own", description: "Pair your own agent, browse starter templates, review agent requests, or try a ready-made agent.", icon: "farmer" },
  { path: "/agents/pair", title: "Pair your agent", description: "Review a signed pairing link, match the 4-word code, and set on-chain limits.", icon: "permit" },
  { path: "/agents/templates", title: "Agent templates", description: "OpenCode and Claude Code starters plus swappable trading strategies.", icon: "book" },
  { path: "/inbox", title: "Agent requests", description: "Approve or decline signed permission requests from your own agent.", icon: "journal" },
  { path: "/farmhands", title: "Ready-made agents · Weathervane & Trench Digger", description: "Built-in Farmhands you can hire on testnet or compare with simplified starter templates.", icon: "seed" },
  { path: "/", title: "Home · bring your own agent", description: "Connect your trading agent or view your vaults and balances.", icon: "leaf" },
  { path: "/vault", title: "Vault · your funds & protections", description: "Deposit, balances, protections, permissions, agent status, and activity.", icon: "layers" },
  { path: "/deploy", title: "Create vault", description: "Deploy a new personal FrogVault, or add an existing factory-verified vault.", icon: "plus" },
  { path: "/withdraw", title: "Withdraw funds", description: "Move tokens back to your wallet, plus advanced owner calls.", icon: "wallet" },
  { path: "/permissions", title: "Permissions", description: "Set per-trade caps, budgets, rate limits, and expiry on-chain.", icon: "shield" },
  { path: "/revoke", title: "Revoke permissions", description: "Permanently revoke active permissions or look up older IDs.", icon: "lock" },
  { path: "/activity", title: "Activity · trade history", description: "Verified on-chain trades, deposits, withdrawals, and permission changes.", icon: "book" },
  { path: "/configure", title: "How Weathervane works", description: "Read-only guide to Weathervane's rules, signals, and safeguards.", icon: "tools" },
  { path: "/adapters", title: "Swap adapters", description: "DEX swap adapters, routes, and price check details.", icon: "tools" },
  { path: "/settings", title: "Settings & networks", description: "Display preferences, motion, and live network contracts.", icon: "settings" },
  { path: "/connect", title: "Wallet & network", description: "Connect an injected browser wallet and choose a supported network.", icon: "wallet" },
  { path: "/faucet", title: "Test funds · faucet", description: "Send testnet HBAR and demo tokens to any wallet address.", icon: "sprout" },
  { path: "/docs", title: "Docs", description: "How Frog Farm works: vaults, agents, permissions, and the price check.", icon: "book" },
  { path: "/farm", title: "All vaults", description: "Map and list view of every vault your wallet owns.", icon: "grid" },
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
    title: "Agents",
    items: [
      { path: "/agents", label: "Your agents", icon: "farmer" },
      { path: "/agents/pair", label: "Pair an agent", icon: "permit" },
      { path: "/agents/templates", label: "Templates", icon: "book" },
      { path: "/inbox", label: "Agent requests", icon: "journal" },
      { path: "/farmhands", label: "Ready-made agents", icon: "seed", also: ["/configure"] },
    ],
  },
  {
    title: "Your vaults",
    items: [
      { path: "/farm", label: "All vaults", icon: "grid" },
      { path: "/vault", label: "Vault detail", icon: "layers" },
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
