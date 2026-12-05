/**
 * Unified plain vocabulary used across the app and Docs.
 * Keep every doc page and visualization aligned to these exact terms and UI labels.
 */

export interface DocsTerm {
  term: string;
  whereInApp: string;
  meaning: string;
}

export const DOCS_TERMS: readonly DocsTerm[] = [
  {
    term: "Vault",
    whereInApp: "Vault, Create vault",
    meaning: "Your own personal smart contract that holds your tokens. Only you can withdraw.",
  },
  {
    term: "Your own agent",
    whereInApp: "Agents, Set up",
    meaning: "An agent you run yourself, such as Claude Code or OpenCode, connected through the hosted skill and frogfarm-agent.",
  },
  {
    term: "Farmhand",
    whereInApp: "Agents, Farmhands",
    meaning: "Farmhands are ready-made, automated trading agents we run for you. They trade only inside your vault's on-chain limits.",
  },
  {
    term: "Permissions",
    whereInApp: "Hire, Set up your plan",
    meaning: "Your signed on-chain limits for an agent: token pair, route, per-trade cap, total budget, trades per window, and expiry.",
  },
  {
    term: "Deposit",
    whereInApp: "Vault, Balances tab",
    meaning: "Transfer tokens from your wallet into your vault.",
  },
  {
    term: "Withdraw funds",
    whereInApp: "Owner controls, Withdraw",
    meaning: "Move tokens out of your vault back to your wallet. Only your owner wallet can call this.",
  },
  {
    term: "The price check",
    whereInApp: "Vault, Protections tab",
    meaning: "An extra vault rule against bad fills. It refuses a swap that fills more than your allowed spread below the Chainlink price. The default is 2% for the pair, 1% per token. On by default. Your limits apply whether it is on or off.",
  },
  {
    term: "Protections",
    whereInApp: "Vault, Protections tab",
    meaning: "The price checks on every trade and how strict they are, plus five rules that are always on.",
  },
  {
    term: "Agent requests",
    whereInApp: "Agent requests, requests badge",
    meaning: "Signed requests from your own agent to add, change, or stop a permission. Nothing changes until you sign.",
  },
  {
    term: "News Gate",
    whereInApp: "Weathervane and Trench Digger",
    meaning: "Off-chain pause on new buys around Fed and CPI announcements, during a USDC depeg, and for 72 hours after a large exchange hack. Never forces a trade.",
  },
  {
    term: "Keep the same total",
    whereInApp: "Change limits on an active permission",
    meaning: "Carries over only your remaining unused budget into updated limits instead of starting a fresh full budget.",
  },
  {
    term: "Revoke permissions",
    whereInApp: "Hire, Stop permissions",
    meaning: "Permanently cancel an agent's active permissions on-chain so no further trades can run.",
  },
  {
    term: "Activity",
    whereInApp: "Vault, Activity tab or Settings menu",
    meaning: "Verified on-chain trades, deposits, withdrawals, and permission changes paired with signed reports.",
  },
  {
    term: "Test funds",
    whereInApp: "Wallet menu, Get test funds",
    meaning: "Testnet faucet for demo tokens, plus test gas on Hedera testnet. Never on mainnets.",
  },
  {
    term: "Settings & networks",
    whereInApp: "Settings menu",
    meaning: "Display preferences, swap adapters, and live contract addresses per network.",
  },
];
