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
    meaning: "Your own personal smart contract that holds your tokens. Only your wallet can withdraw.",
  },
  {
    term: "Farmhand",
    whereInApp: "Farmhands",
    meaning: "Automated trading agent that trades inside your vault's on-chain limits.",
  },
  {
    term: "Permissions",
    whereInApp: "Permissions, Set trading permissions",
    meaning: "Your signed on-chain limits for an agent: token pair, per-trade cap, total budget, trades per 6-hour window, and expiry.",
  },
  {
    term: "Deposit",
    whereInApp: "Vault, Balances tab",
    meaning: "Transfer tokens from your wallet into your vault.",
  },
  {
    term: "Withdraw funds",
    whereInApp: "Settings menu, Withdraw funds",
    meaning: "Move tokens out of your vault back to your wallet. Only your owner wallet can call this.",
  },
  {
    term: "The price check",
    whereInApp: "Enforced by your vault contract",
    meaning: "A built-in vault rule that blocks any swap filling worse than Chainlink minus your allowed spread, about 1% to 2%.",
  },
  {
    term: "News Gate",
    whereInApp: "Weathervane and Trench Digger",
    meaning: "Off-chain safety pause on new buys around Fed and CPI announcements, during a USDC depeg, and for 72 hours after major crypto shocks. Never forces a trade.",
  },
  {
    term: "Keep the same total",
    whereInApp: "Change limits on an active permission",
    meaning: "Carries over only your remaining unused budget into updated limits instead of starting a fresh full budget.",
  },
  {
    term: "Revoke permissions",
    whereInApp: "Permissions, Revoke permissions",
    meaning: "Permanently cancel an agent's active permissions on-chain so no further trades can run.",
  },
  {
    term: "Activity",
    whereInApp: "Vault, Activity tab or Settings menu",
    meaning: "Verified on-chain trades, deposits, withdrawals, and permission changes paired with signed decision notes.",
  },
  {
    term: "Settings & networks",
    whereInApp: "Settings menu",
    meaning: "Display preferences, swap adapters, and live contract addresses per network.",
  },
];
