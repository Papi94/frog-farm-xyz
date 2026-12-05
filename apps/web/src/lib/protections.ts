import { TOKEN_PROTECTION_REVIEW_TEXT } from "./vaultSafety";
import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddress,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { frogVaultAbi, guardedUniswapV3AdapterAbi } from "@/abi";
import {
  DEFAULT_MAX_FEED_AGE_SECONDS,
  DEFAULT_SPREAD_BPS,
  MAX_TOKEN_SPREAD_BPS,
  defaultMaxFeedAge,
  findFeed,
  findToken,
  type ChainConfig,
} from "@/config/chains";
import { adapterInfo, adapterLabel } from "./adapters";
import type { VaultState } from "./chainReads";
import { ORACLE_CHECK_REQUIRED_TEXT } from "./priceCheck";
import {
  DEFAULT_GUARD_CONFIG,
  GUARD_BOUNDS,
  readGuardProfile,
  readGuardSettings,
  resetGuardConfigTx,
  setGuardConfigTx,
  setGuardConfigVaultCall,
  validateGuardConfig,
  type GuardConfig,
  type GuardProfile,
  type GuardSettings,
} from "./guardSettings";
import {
  encodeMulticall,
  encodeSetTokens,
  validateTokenSetting,
  type TokenConfigInput,
  type TokenSettingInput,
} from "./vaultCalls";

/** Plain-language line shown when a token's Chainlink price check is off on a vault with an active guarded adapter. */
export const CHAINLINK_OFF_GUARDED_LINE =
  "Trades use your slippage limit and the pool safety checks instead of Chainlink.";

/** Plain-language line shown when Chainlink is off on a testnet vault without a guarded adapter. */
export const CHAINLINK_OFF_PLAIN_TESTNET_LINE =
  "No pool safety checks on this adapter. The only price protection is your agent's minimum output from a fresh quote less your slippage limit.";

/** Plain-language line shown when Chainlink is off on a mainnet vault without a guarded adapter. */
export const CHAINLINK_OFF_PLAIN_MAINNET_LINE =
  "No pool safety checks on this adapter. The only price protection is your agent's minimum output, which mainnet plans block until a guarded adapter is enabled.";

/** Backwards-compatible alias for the guarded-adapter Chainlink-off copy. */
export const CHAINLINK_OFF_LINE = CHAINLINK_OFF_GUARDED_LINE;

/**
 * Returns the honest Chainlink-off explanation based on whether a guarded adapter is active on the vault
 * and whether the chain is a testnet. Never claims pool safety checks when the vault uses a plain adapter.
 */
export function chainlinkOffLine(options: {
  guardActive: boolean;
  testnet: boolean;
  oracleRequired?: boolean;
}): string {
  if (options.guardActive) {
    return options.oracleRequired ? ORACLE_CHECK_REQUIRED_TEXT : CHAINLINK_OFF_GUARDED_LINE;
  }
  return options.testnet ? CHAINLINK_OFF_PLAIN_TESTNET_LINE : CHAINLINK_OFF_PLAIN_MAINNET_LINE;
}

/** Honest plain line shown whenever a vault does not have a guarded Uniswap adapter enabled. */
export const POOL_SAFETY_UNAVAILABLE_LINE =
  "Pool safety: available with the guarded Uniswap adapter";

/** Five contract-enforced invariants that are always on and never editable. */
export const ALWAYS_ON_PROTECTIONS = [
  "Your agent can only make the price limit stricter, never looser",
  "Trade proceeds always return to your vault",
  "Only routes you approved",
  "Only you can withdraw",
  "Revoke any agent at any time",
] as const;

export type ProtectionPresetId = "strict" | "standard" | "relaxed";
export type ProtectionChoiceId = ProtectionPresetId | "custom";

export interface ProtectionPreset {
  id: ProtectionPresetId;
  label: string;
  tagline: string;
  /** Per-token Chainlink spread in basis points (pair total is the sum of both sides). */
  maxSpreadBps: number;
  /** Extra buffer above each token's Chainlink feed heartbeat, in seconds. */
  stalenessBufferSeconds: number;
  /** Guarded Uniswap adapter config for this preset. Always keeps all safety checks enabled. */
  guard: Readonly<GuardConfig>;
}

/**
 * Three owner presets matching FrogVault and GuardedUniswapV3Adapter bounds.
 * Presets always keep Chainlink price check, pool TWAP check, and pool-vs-Chainlink check enabled.
 */
export const PROTECTION_PRESETS: readonly ProtectionPreset[] = [
  {
    id: "strict",
    label: "Strict",
    tagline: "Tighter price limits and lower slippage on every swap.",
    maxSpreadBps: 50,
    stalenessBufferSeconds: 30 * 60,
    guard: Object.freeze({
      twapCheckDisabled: false,
      oracleCheckDisabled: false,
      maxSpotTwapDeviationBps: 100,
      maxSpotOracleDeviationBps: 150,
      maxSlippageBps: 25,
      twapWindow: 600,
    }),
  },
  {
    id: "standard",
    label: "Standard",
    tagline: "Balanced defaults matching the vault and adapter rules.",
    maxSpreadBps: DEFAULT_SPREAD_BPS,
    stalenessBufferSeconds: 60 * 60,
    guard: DEFAULT_GUARD_CONFIG,
  },
  {
    id: "relaxed",
    label: "Relaxed",
    tagline: "Wider room for faster moves while keeping every check on.",
    maxSpreadBps: 200,
    stalenessBufferSeconds: 180 * 60,
    guard: Object.freeze({
      twapCheckDisabled: false,
      oracleCheckDisabled: false,
      maxSpotTwapDeviationBps: 400,
      maxSpotOracleDeviationBps: 500,
      maxSlippageBps: 150,
      twapWindow: 180,
    }),
  },
] as const;

export function getProtectionPreset(id: ProtectionPresetId): ProtectionPreset {
  return PROTECTION_PRESETS.find((p) => p.id === id) ?? PROTECTION_PRESETS[1];
}

export type GuardProbeState =
  | { status: "loading" }
  | {
      status: "active";
      adapter: Address;
      label: string;
      settings: GuardSettings;
      profile?: GuardProfile;
    }
  | {
      status: "coming";
      /** Human-readable explanation of why pool safety is not active on this vault yet. */
      detail: string;
      /** Enabled plain adapter label, when one is configured. */
      plainAdapterLabel?: string;
    }
  | {
      status: "error";
      message: string;
    };

export interface TokenProtectionDraft {
  address: Address;
  symbol: string;
  name: string;
  /** Whether the token is currently allowed in this vault on-chain. */
  onChainAllowed: boolean;
  /** Whether this token will be saved as allowed when submitted. */
  allowed: boolean;
  /** Plain toggle: true means Chainlink price check is ON (oracleCheckDisabled = false). */
  chainlinkEnabled: boolean;
  /** Raw feed address text (editable when a token has no default feed). */
  feed: string;
  /** Feed description when known in chain config. */
  feedDescription?: string;
  /** Feed heartbeat in seconds when known in chain config. */
  feedHeartbeatSeconds?: number;
  /** Per-token max spread percentage text, e.g. "1" for 1% (100 bps). */
  maxSpreadPct: string;
  /** Max Chainlink price age in minutes text, e.g. "1500" for 25 hours. */
  maxAgeMinutes: string;
}

export interface GuardProtectionDraft {
  /** Plain toggle: true means pool spot vs recent average check is ON. */
  twapCheckEnabled: boolean;
  /** Plain toggle: true means pool spot vs Chainlink check is ON. */
  oracleCheckEnabled: boolean;
  /** Max slippage percentage text, e.g. "0.5" (default 0.5%, max 5%). */
  maxSlippagePct: string;
  /** Max pool live vs recent average deviation percentage text, e.g. "2". */
  maxSpotTwapDeviationPct: string;
  /** Max pool live vs Chainlink deviation percentage text, e.g. "3". */
  maxSpotOracleDeviationPct: string;
  /** Recent pool average window in minutes text, e.g. "5". */
  twapWindowMinutes: string;
}

export interface ProtectionsDraft {
  tokens: TokenProtectionDraft[];
  guard: GuardProtectionDraft;
  /** True when the owner explicitly chose to reset guarded adapter overrides to contract defaults. */
  resetGuardToDefaults: boolean;
}

export interface ProtectionsValidationIssue {
  scope: "token" | "guard" | "general";
  tokenAddress?: Address;
  field: string;
  message: string;
}

export type ProtectionsTxKind = "setTokens" | "setGuardConfig" | "resetGuardConfig" | "multicall";

export interface ProtectionsTransactionPlan {
  kind: ProtectionsTxKind;
  to: Address;
  targetLabel: string;
  data: Hex;
  changedTokens: TokenSettingInput[];
  guardUpdate?: {
    adapter: Address;
    mode: "set" | "reset";
    config: GuardConfig;
  };
  /** Human-readable plain summary of what MetaMask will sign. */
  whatThisDoes: string;
  /** Exact rows for fine-print and review rendering (no parentheses or em dashes). */
  decodedRows: [string, string][];
}

export interface DecodedProtectionsTransaction {
  kind: ProtectionsTxKind;
  to: Address;
  tokenSettings: TokenSettingInput[];
  guardUpdate?: {
    adapter: Address;
    vault: Address;
    mode: "set" | "reset";
    config?: GuardConfig;
  };
  matchesReview: boolean;
}

const sameAddr = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Formats basis points as a clean percent string: 50 -> "0.5%", 100 -> "1%", 25 -> "0.25%". */
export function formatBpsPercent(bps: number): string {
  const whole = Math.floor(bps / 100);
  const rem = Math.abs(bps % 100);
  if (rem === 0) return `${whole}%`;
  const frac = String(rem).padStart(2, "0").replace(/0+$/, "");
  return `${whole}.${frac}%`;
}

/** Formats basis points as bare numeric percentage text for inputs: 50 -> "0.5", 100 -> "1". */
export function bpsToPercentInput(bps: number): string {
  const whole = Math.floor(bps / 100);
  const rem = Math.abs(bps % 100);
  if (rem === 0) return String(whole);
  const frac = String(rem).padStart(2, "0").replace(/0+$/, "");
  return `${whole}.${frac}`;
}

/** Parses a percentage string (at most 2 decimal places) into exact integer basis points. */
export function parsePercentToBps(raw: string): number | undefined {
  const trimmed = raw.trim().replace(/%$/, "").trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) return undefined;
  const [wholePart, fracPart = ""] = trimmed.split(".");
  const bps = Number(wholePart) * 100 + Number(fracPart.padEnd(2, "0"));
  return Number.isSafeInteger(bps) ? bps : undefined;
}

/** Parses a whole positive number of minutes. */
export function parseWholeMinutes(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const minutes = Number(trimmed);
  return Number.isSafeInteger(minutes) && minutes >= 1 ? minutes : undefined;
}

/** Formats seconds into a clean minutes label without parentheses, e.g. "1500 minutes · 25 hours". */
export function formatMinutesLabel(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  const unit = minutes === 1 ? "minute" : "minutes";
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${minutes} ${unit} · ${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} ${unit}`;
}

/** Computes a preset's safe max feed age in seconds for a token's heartbeat. */
export function presetMaxStalenessSeconds(heartbeatSeconds: number | undefined, preset: ProtectionPreset): number {
  const baseHeartbeat = heartbeatSeconds ?? DEFAULT_MAX_FEED_AGE_SECONDS - 3_600;
  return baseHeartbeat + preset.stalenessBufferSeconds;
}

/** Builds initial editable token + guard drafts from live vault state and guard probe results. */
export function createProtectionsDraft(
  config: ChainConfig,
  state: VaultState,
  guardProbe: GuardProbeState,
): ProtectionsDraft {
  const tokens: TokenProtectionDraft[] = state.tokens.map((vaultToken) => {
    const meta = findToken(config, vaultToken.address);
    const cfg = vaultToken.config;
    const configuredFeed = meta?.feed;
    const hasOnChainFeed = cfg.feed && !sameAddr(cfg.feed, zeroAddress);
    const activeFeed = hasOnChainFeed ? cfg.feed : configuredFeed?.address ?? "";
    const feedMeta = findFeed(config, activeFeed) ?? configuredFeed;
    const defaultAgeSec = defaultMaxFeedAge(feedMeta);
    const spreadBps = cfg.allowed ? cfg.maxSpreadBps : DEFAULT_SPREAD_BPS;
    const stalenessSec = cfg.allowed && cfg.maxStaleness > 0 ? cfg.maxStaleness : defaultAgeSec;

    return {
      address: vaultToken.address,
      symbol: vaultToken.symbol || meta?.symbol || vaultToken.address,
      name: meta?.name ?? vaultToken.symbol,
      onChainAllowed: cfg.allowed,
      // Never flip disallowed tokens to allowed from Protections; only edit protection fields of allowed tokens.
      allowed: cfg.allowed,
      chainlinkEnabled: cfg.allowed ? !cfg.oracleCheckDisabled : true,
      feed: activeFeed,
      feedDescription: feedMeta?.description,
      feedHeartbeatSeconds: feedMeta?.heartbeatSeconds,
      maxSpreadPct: bpsToPercentInput(spreadBps),
      maxAgeMinutes: String(Math.max(1, Math.round(stalenessSec / 60))),
    };
  });

  const guardCfg = guardProbe.status === "active" ? guardProbe.settings.config : DEFAULT_GUARD_CONFIG;
  return {
    tokens,
    guard: guardConfigToDraft(guardCfg),
    resetGuardToDefaults: false,
  };
}

export function guardConfigToDraft(cfg: GuardConfig): GuardProtectionDraft {
  return {
    twapCheckEnabled: !cfg.twapCheckDisabled,
    oracleCheckEnabled: !cfg.oracleCheckDisabled,
    maxSlippagePct: bpsToPercentInput(cfg.maxSlippageBps),
    maxSpotTwapDeviationPct: bpsToPercentInput(cfg.maxSpotTwapDeviationBps),
    maxSpotOracleDeviationPct: bpsToPercentInput(cfg.maxSpotOracleDeviationBps),
    twapWindowMinutes: String(Math.round(cfg.twapWindow / 60)),
  };
}

/** Applies one of the three named presets (Strict, Standard, Relaxed). Presets never turn safety checks off or allow disallowed tokens. */
export function applyProtectionPreset(
  draft: ProtectionsDraft,
  presetId: ProtectionPresetId,
): ProtectionsDraft {
  const preset = getProtectionPreset(presetId);
  return {
    tokens: draft.tokens.map((row) => {
      if (!row.onChainAllowed || !row.allowed) return row;
      const ageSec = presetMaxStalenessSeconds(row.feedHeartbeatSeconds, preset);
      return {
        ...row,
        chainlinkEnabled: true,
        maxSpreadPct: bpsToPercentInput(preset.maxSpreadBps),
        maxAgeMinutes: String(Math.round(ageSec / 60)),
      };
    }),
    guard: guardConfigToDraft(preset.guard),
    resetGuardToDefaults: false,
  };
}

/** Detects whether the current draft matches Strict, Standard, Relaxed, or Custom. */
export function detectProtectionChoice(
  draft: ProtectionsDraft,
  guardActive: boolean,
): ProtectionChoiceId {
  const activeTokens = draft.tokens.filter((row) => row.onChainAllowed && row.allowed);
  if (activeTokens.length === 0 && !guardActive) return "standard";
  for (const preset of PROTECTION_PRESETS) {
    const tokensMatch = activeTokens.every((row) => {
      if (!row.chainlinkEnabled) return false;
      const spreadBps = parsePercentToBps(row.maxSpreadPct);
      const ageMin = parseWholeMinutes(row.maxAgeMinutes);
      const expectedAgeMin = Math.round(presetMaxStalenessSeconds(row.feedHeartbeatSeconds, preset) / 60);
      return spreadBps === preset.maxSpreadBps && ageMin === expectedAgeMin;
    });
    if (!tokensMatch) continue;
    if (!guardActive) return preset.id;

    const guard = parseGuardDraft(draft.guard);
    if (!guard.config) continue;
    if (sameGuardConfig(guard.config, preset.guard)) return preset.id;
  }
  return "custom";
}

/**
 * Returns symbols of allowed Chainlink-checked tokens whose spread or max feed age exceeds
 * the default Farmhand limits (100 bps spread or heartbeat + 1h max age).
 */
export function tokensExceedingHostedFarmhandLimits(
  config: ChainConfig,
  draft: ProtectionsDraft,
): string[] {
  const symbols: string[] = [];
  for (const row of draft.tokens) {
    if (!row.onChainAllowed || !row.allowed || !row.chainlinkEnabled) continue;
    const spreadBps = parsePercentToBps(row.maxSpreadPct);
    const ageMin = parseWholeMinutes(row.maxAgeMinutes);
    const feedMeta = findFeed(config, row.feed.trim()) ?? findToken(config, row.address)?.feed;
    const defaultAgeSec = defaultMaxFeedAge(feedMeta);
    const exceedsSpread = spreadBps !== undefined && spreadBps > DEFAULT_SPREAD_BPS;
    const exceedsAge = ageMin !== undefined && ageMin * 60 > defaultAgeSec;
    if (exceedsSpread || exceedsAge) {
      symbols.push(row.symbol);
    }
  }
  return symbols;
}

export function sameGuardConfig(a: GuardConfig, b: GuardConfig): boolean {
  return (
    a.twapCheckDisabled === b.twapCheckDisabled &&
    a.oracleCheckDisabled === b.oracleCheckDisabled &&
    a.maxSpotTwapDeviationBps === b.maxSpotTwapDeviationBps &&
    a.maxSpotOracleDeviationBps === b.maxSpotOracleDeviationBps &&
    a.maxSlippageBps === b.maxSlippageBps &&
    a.twapWindow === b.twapWindow
  );
}

export function sameTokenConfig(a: TokenConfigInput, b: TokenConfigInput): boolean {
  return (
    a.allowed === b.allowed &&
    a.oracleCheckDisabled === b.oracleCheckDisabled &&
    sameAddr(a.feed, b.feed) &&
    a.maxSpreadBps === b.maxSpreadBps &&
    a.maxStaleness === b.maxStaleness
  );
}

/** Parses and validates the guarded Uniswap adapter draft values against contract hard bounds. */
export function parseGuardDraft(
  draft: GuardProtectionDraft,
): { config?: GuardConfig; issues: ProtectionsValidationIssue[] } {
  const issues: ProtectionsValidationIssue[] = [];
  const maxSlippageBps = parsePercentToBps(draft.maxSlippagePct);
  if (
    maxSlippageBps === undefined ||
    maxSlippageBps < GUARD_BOUNDS.maxSlippageBps.min ||
    maxSlippageBps > GUARD_BOUNDS.maxSlippageBps.max
  ) {
    issues.push({
      scope: "guard",
      field: "maxSlippagePct",
      message: `Max slippage must be between ${formatBpsPercent(GUARD_BOUNDS.maxSlippageBps.min)} and ${formatBpsPercent(GUARD_BOUNDS.maxSlippageBps.max)}.`,
    });
  }

  const maxSpotTwapDeviationBps = parsePercentToBps(draft.maxSpotTwapDeviationPct);
  if (
    maxSpotTwapDeviationBps === undefined ||
    maxSpotTwapDeviationBps < GUARD_BOUNDS.maxSpotTwapDeviationBps.min ||
    maxSpotTwapDeviationBps > GUARD_BOUNDS.maxSpotTwapDeviationBps.max
  ) {
    issues.push({
      scope: "guard",
      field: "maxSpotTwapDeviationPct",
      message: `Pool live vs average limit must be between ${formatBpsPercent(GUARD_BOUNDS.maxSpotTwapDeviationBps.min)} and ${formatBpsPercent(GUARD_BOUNDS.maxSpotTwapDeviationBps.max)}.`,
    });
  }

  const maxSpotOracleDeviationBps = parsePercentToBps(draft.maxSpotOracleDeviationPct);
  if (
    maxSpotOracleDeviationBps === undefined ||
    maxSpotOracleDeviationBps < GUARD_BOUNDS.maxSpotOracleDeviationBps.min ||
    maxSpotOracleDeviationBps > GUARD_BOUNDS.maxSpotOracleDeviationBps.max
  ) {
    issues.push({
      scope: "guard",
      field: "maxSpotOracleDeviationPct",
      message: `Pool vs Chainlink limit must be between ${formatBpsPercent(GUARD_BOUNDS.maxSpotOracleDeviationBps.min)} and ${formatBpsPercent(GUARD_BOUNDS.maxSpotOracleDeviationBps.max)}.`,
    });
  }

  const twapMinutes = parseWholeMinutes(draft.twapWindowMinutes);
  const twapWindow = twapMinutes === undefined ? undefined : twapMinutes * 60;
  if (
    twapWindow === undefined ||
    twapWindow < GUARD_BOUNDS.twapWindow.min ||
    twapWindow > GUARD_BOUNDS.twapWindow.max
  ) {
    issues.push({
      scope: "guard",
      field: "twapWindowMinutes",
      message: `Pool average window must be a whole number from ${GUARD_BOUNDS.twapWindow.min / 60} to ${GUARD_BOUNDS.twapWindow.max / 60} minutes.`,
    });
  }

  if (
    issues.length > 0 ||
    maxSlippageBps === undefined ||
    maxSpotTwapDeviationBps === undefined ||
    maxSpotOracleDeviationBps === undefined ||
    twapWindow === undefined
  ) {
    return { issues };
  }

  const config: GuardConfig = {
    twapCheckDisabled: !draft.twapCheckEnabled,
    oracleCheckDisabled: !draft.oracleCheckEnabled,
    maxSpotTwapDeviationBps,
    maxSpotOracleDeviationBps,
    maxSlippageBps,
    twapWindow,
  };
  const contractErrors = validateGuardConfig(config);
  for (const [field, message] of Object.entries(contractErrors)) {
    if (message) issues.push({ scope: "guard", field, message });
  }
  return issues.length === 0 ? { config, issues } : { issues };
}

/**
 * Validates every edited token and guard setting and builds ONE owner transaction covering all changes.
 * Returns `plan: undefined` with empty `issues` when nothing differs from the vault's live on-chain settings.
 */
export function buildProtectionsPlan(input: {
  config: ChainConfig;
  state: VaultState;
  guardProbe: GuardProbeState;
  draft: ProtectionsDraft;
}): {
  plan?: ProtectionsTransactionPlan;
  issues: ProtectionsValidationIssue[];
  hasChanges: boolean;
} {
  const { config, state, guardProbe, draft } = input;
  const issues: ProtectionsValidationIssue[] = [];
  const changedTokens: TokenSettingInput[] = [];

  for (const row of draft.tokens) {
    const existing = state.tokens.find((t) => sameAddr(t.address, row.address))?.config;
    // Protections never changes a token's whitelist status (`allowed`); it only edits
    // protection fields on tokens that are already allowed on-chain.
    if (!existing || !existing.allowed) continue;
    if (state.requireOracle && !row.chainlinkEnabled) {
      issues.push({ scope: "token", tokenAddress: row.address, field: "oracleCheckDisabled",
        message: TOKEN_PROTECTION_REVIEW_TEXT["oracle-check-required"] });
      continue;
    }


    const feedTrimmed = row.feed.trim();
    let feed: Address = zeroAddress;
    if (feedTrimmed) {
      if (isAddress(feedTrimmed, { strict: false })) {
        feed = getAddress(feedTrimmed);
      } else {
        issues.push({
          scope: "token",
          tokenAddress: row.address,
          field: "feed",
          message: `${row.symbol}: enter a valid Chainlink feed address.`,
        });
      }
    } else if (row.chainlinkEnabled) {
      issues.push({
        scope: "token",
        tokenAddress: row.address,
        field: "feed",
        message: `${row.symbol}: Chainlink price check requires a feed address.`,
      });
    }

    const spreadBps = parsePercentToBps(row.maxSpreadPct);
    if (spreadBps === undefined || spreadBps < 0 || spreadBps > MAX_TOKEN_SPREAD_BPS) {
      issues.push({
        scope: "token",
        tokenAddress: row.address,
        field: "maxSpreadPct",
        message: `${row.symbol}: max spread must be between 0% and ${formatBpsPercent(MAX_TOKEN_SPREAD_BPS)}.`,
      });
    }

    const ageMin = parseWholeMinutes(row.maxAgeMinutes);
    const maxStaleness = ageMin === undefined ? undefined : ageMin * 60;
    if (maxStaleness === undefined || maxStaleness <= 0 || maxStaleness > 0xffff_ffff) {
      issues.push({
        scope: "token",
        tokenAddress: row.address,
        field: "maxAgeMinutes",
        message: `${row.symbol}: max price age must be at least 1 minute.`,
      });
    }

    if (
      spreadBps === undefined ||
      maxStaleness === undefined ||
      issues.some((i) => i.tokenAddress && sameAddr(i.tokenAddress, row.address))
    ) {
      continue;
    }

    const nextSetting: TokenSettingInput = {
      token: getAddress(row.address),
      config: {
        // Strictly preserve the on-chain allowed state (always true here).
        allowed: existing.allowed,
        oracleCheckDisabled: !row.chainlinkEnabled,
        feed,
        maxSpreadBps: spreadBps,
        maxStaleness,
      },
    };
    const tokenErrors = validateTokenSetting(nextSetting);
    if (tokenErrors.length > 0) {
      for (const message of tokenErrors) {
        issues.push({ scope: "token", tokenAddress: row.address, field: "token", message: `${row.symbol}: ${message}` });
      }
      continue;
    }
    if (!sameTokenConfig(existing, nextSetting.config)) {
      changedTokens.push(nextSetting);
    }
  }

  let guardUpdate: ProtectionsTransactionPlan["guardUpdate"];
  const guardProfile: GuardProfile =
    guardProbe.status === "active" && guardProbe.profile
      ? guardProbe.profile
      : { oracleRequired: false };
  if (guardProbe.status === "active") {
    if (draft.resetGuardToDefaults) {
      if (!guardProbe.settings.isDefault) {
        guardUpdate = {
          adapter: getAddress(guardProbe.adapter),
          mode: "reset",
          config: { ...DEFAULT_GUARD_CONFIG },
        };
      }
    } else {
      const parsedGuard = parseGuardDraft(draft.guard);
      issues.push(...parsedGuard.issues);
      if (parsedGuard.config) {
        const profileErrors = validateGuardConfig(parsedGuard.config, guardProfile);
        if (profileErrors.oracleCheckDisabled) {
          issues.push({
            scope: "guard",
            field: "oracleCheckDisabled",
            message: `Pool vs Chainlink check: ${profileErrors.oracleCheckDisabled}.`,
          });
        } else if (!sameGuardConfig(parsedGuard.config, guardProbe.settings.config)) {
          guardUpdate = {
            adapter: getAddress(guardProbe.adapter),
            mode: "set",
            config: parsedGuard.config,
          };
        }
      }
    }
  }

  const hasChanges = changedTokens.length > 0 || guardUpdate !== undefined;
  if (issues.length > 0 || !hasChanges) {
    return { issues, hasChanges };
  }

  const vault = getAddress(state.address);
  const symbolFor = (addr: Address) =>
    draft.tokens.find((t) => sameAddr(t.address, addr))?.symbol ??
    findToken(config, addr)?.symbol ??
    addr;

  const offLine = chainlinkOffLine({
    guardActive: guardProbe.status === "active",
    testnet: config.testnet,
    oracleRequired: guardProbe.status === "active" && Boolean(guardProbe.profile?.oracleRequired),
  });
  const decodedRows: [string, string][] = [];
  for (const setting of changedTokens) {
    const sym = symbolFor(setting.token);
    const c = setting.config;
    if (c.oracleCheckDisabled) {
      decodedRows.push([`${sym} price check`, `Off · ${offLine}`]);
    } else {
      const feedDesc = findFeed(config, c.feed)?.description ?? c.feed;
      decodedRows.push([
        `${sym} price check`,
        `On · max ${formatBpsPercent(c.maxSpreadBps)} below Chainlink · ignore older than ${Math.round(c.maxStaleness / 60)} minutes · ${feedDesc}`,
      ]);
    }
  }

  if (guardUpdate) {
    const g = guardUpdate.config;
    if (guardUpdate.mode === "reset") {
      decodedRows.push([
        "Pool safety reset",
        `Adapter defaults · max slippage ${formatBpsPercent(DEFAULT_GUARD_CONFIG.maxSlippageBps)} · live vs average ${formatBpsPercent(DEFAULT_GUARD_CONFIG.maxSpotTwapDeviationBps)} over ${DEFAULT_GUARD_CONFIG.twapWindow / 60} minutes · pool vs Chainlink ${formatBpsPercent(DEFAULT_GUARD_CONFIG.maxSpotOracleDeviationBps)}`,
      ]);
    } else {
      decodedRows.push([
        "Max slippage",
        `${formatBpsPercent(g.maxSlippageBps)} below recent pool average`,
      ]);
      decodedRows.push([
        "Pool live vs average check",
        g.twapCheckDisabled
          ? "Off · slippage limit still enforced"
          : `On · max ${formatBpsPercent(g.maxSpotTwapDeviationBps)} over ${Math.round(g.twapWindow / 60)} minutes`,
      ]);
      decodedRows.push([
        "Pool vs Chainlink check",
        g.oracleCheckDisabled
          ? "Off"
          : `On · max ${formatBpsPercent(g.maxSpotOracleDeviationBps)}`,
      ]);
    }
  }

  // Case 1: Both token settings and guarded adapter settings changed -> one FrogVault.multicall transaction.
  if (changedTokens.length > 0 && guardUpdate) {
    const setTokensData = encodeSetTokens(changedTokens);
    const guardCallData =
      guardUpdate.mode === "reset"
        ? encodeResetGuardVaultCall(guardUpdate.adapter, vault)
        : setGuardConfigVaultCall(guardUpdate.adapter, vault, guardUpdate.config, guardProfile);
    const data = encodeMulticall([setTokensData, guardCallData]);
    const tokenNames = changedTokens.map((t) => symbolFor(t.token)).join(" and ");
    return {
      issues: [],
      hasChanges: true,
      plan: {
        kind: "multicall",
        to: vault,
        targetLabel: "your vault",
        data,
        changedTokens,
        guardUpdate,
        whatThisDoes: `Updates Chainlink price checks for ${tokenNames} and pool safety limits on your vault in one signature. No funds move.`,
        decodedRows: [["Vault call", "FrogVault · multicall · setTokens and adapter guard update"], ...decodedRows],
      },
    };
  }

  // Case 2: Only token settings changed -> FrogVault.setTokens.
  if (changedTokens.length > 0) {
    const data = encodeSetTokens(changedTokens);
    const tokenNames = changedTokens.map((t) => symbolFor(t.token)).join(" and ");
    return {
      issues: [],
      hasChanges: true,
      plan: {
        kind: "setTokens",
        to: vault,
        targetLabel: "your vault",
        data,
        changedTokens,
        whatThisDoes: `Updates Chainlink price check settings for ${tokenNames} on your vault. No funds move.`,
        decodedRows: [["Vault call", "FrogVault · setTokens"], ...decodedRows],
      },
    };
  }

  // Case 3: Only guarded adapter settings changed -> direct GuardedUniswapV3Adapter call.
  const gu = guardUpdate!;
  const tx =
    gu.mode === "reset"
      ? resetGuardConfigTx(gu.adapter, vault)
      : setGuardConfigTx(gu.adapter, vault, gu.config, guardProfile);
  return {
    issues: [],
    hasChanges: true,
    plan: {
      kind: gu.mode === "reset" ? "resetGuardConfig" : "setGuardConfig",
      to: tx.to,
      targetLabel: "your guarded Uniswap adapter",
      data: tx.data,
      changedTokens: [],
      guardUpdate: gu,
      whatThisDoes:
        gu.mode === "reset"
          ? "Resets your vault's Uniswap pool safety limits to adapter defaults. No funds move."
          : `Updates your vault's Uniswap slippage limit to ${formatBpsPercent(gu.config.maxSlippageBps)} and pool safety settings. No funds move.`,
      decodedRows: [
        [
          "Adapter call",
          gu.mode === "reset"
            ? "GuardedUniswapV3Adapter · resetGuardConfig"
            : "GuardedUniswapV3Adapter · setGuardConfig",
        ],
        ...decodedRows,
      ],
    },
  };
}

function encodeResetGuardVaultCall(adapter: Address, vault: Address): Hex {
  const inner = resetGuardConfigTx(adapter, vault);
  return encodeFunctionData({
    abi: frogVaultAbi,
    functionName: "ownerExecute",
    args: [[{ target: inner.to, value: 0n, data: inner.data }]],
  });
}

/**
 * Decodes the exact outgoing calldata of a protections update and verifies field-by-field
 * agreement against the reviewed plan before allowing the owner to sign.
 */
export function decodeProtectionsTransaction(
  plan: ProtectionsTransactionPlan,
  vault: Address,
): DecodedProtectionsTransaction | undefined {
  try {
    if (plan.kind === "setTokens") {
      if (!sameAddr(plan.to, vault)) return undefined;
      const decoded = decodeFunctionData({ abi: frogVaultAbi, data: plan.data });
      if (decoded.functionName !== "setTokens") return undefined;
      const tokenSettings = normalizeDecodedTokens(decoded.args[0]);
      const matchesReview =
        plan.guardUpdate === undefined && tokensMatchExactly(tokenSettings, plan.changedTokens);
      return { kind: "setTokens", to: plan.to, tokenSettings, matchesReview };
    }

    if (plan.kind === "setGuardConfig" || plan.kind === "resetGuardConfig") {
      const guard = decodeAdapterGuardCall(plan.to, plan.data);
      if (!guard) return undefined;
      const matchesReview =
        plan.changedTokens.length === 0 &&
        plan.guardUpdate !== undefined &&
        sameAddr(guard.adapter, plan.guardUpdate.adapter) &&
        sameAddr(guard.vault, vault) &&
        guard.mode === plan.guardUpdate.mode &&
        (guard.mode === "reset" ||
          (guard.config !== undefined && sameGuardConfig(guard.config, plan.guardUpdate.config)));
      return { kind: plan.kind, to: plan.to, tokenSettings: [], guardUpdate: guard, matchesReview };
    }

    // multicall([setTokens, ownerExecute([adapter.setGuardConfig | resetGuardConfig])])
    if (!sameAddr(plan.to, vault)) return undefined;
    const outer = decodeFunctionData({ abi: frogVaultAbi, data: plan.data });
    if (outer.functionName !== "multicall") return undefined;
    const [calls] = outer.args;
    if (calls.length !== 2) return undefined;

    const first = decodeFunctionData({ abi: frogVaultAbi, data: calls[0] });
    if (first.functionName !== "setTokens") return undefined;
    const tokenSettings = normalizeDecodedTokens(first.args[0]);

    const second = decodeFunctionData({ abi: frogVaultAbi, data: calls[1] });
    if (second.functionName !== "ownerExecute") return undefined;
    const [ownerCalls] = second.args;
    if (ownerCalls.length !== 1 || ownerCalls[0].value !== 0n) return undefined;
    const guard = decodeAdapterGuardCall(ownerCalls[0].target, ownerCalls[0].data);
    if (!guard) return undefined;

    const matchesReview =
      tokensMatchExactly(tokenSettings, plan.changedTokens) &&
      plan.guardUpdate !== undefined &&
      sameAddr(guard.adapter, plan.guardUpdate.adapter) &&
      sameAddr(guard.vault, vault) &&
      guard.mode === plan.guardUpdate.mode &&
      (guard.mode === "reset" ||
        (guard.config !== undefined && sameGuardConfig(guard.config, plan.guardUpdate.config)));
    return { kind: "multicall", to: plan.to, tokenSettings, guardUpdate: guard, matchesReview };
  } catch {
    return undefined;
  }
}

function normalizeDecodedTokens(
  entries: readonly {
    token: Address;
    config: {
      allowed: boolean;
      oracleCheckDisabled: boolean;
      feed: Address;
      maxSpreadBps: number;
      maxStaleness: number;
    };
  }[],
): TokenSettingInput[] {
  return entries.map((entry) => ({
    token: entry.token,
    config: {
      allowed: entry.config.allowed,
      oracleCheckDisabled: entry.config.oracleCheckDisabled,
      feed: entry.config.feed,
      maxSpreadBps: Number(entry.config.maxSpreadBps),
      maxStaleness: Number(entry.config.maxStaleness),
    },
  }));
}

function tokensMatchExactly(
  decoded: readonly TokenSettingInput[],
  expected: readonly TokenSettingInput[],
): boolean {
  if (decoded.length !== expected.length || decoded.length === 0) return false;
  return decoded.every(
    (entry, i) =>
      sameAddr(entry.token, expected[i].token) && sameTokenConfig(entry.config, expected[i].config),
  );
}

function decodeAdapterGuardCall(
  adapter: Address,
  data: Hex,
): NonNullable<DecodedProtectionsTransaction["guardUpdate"]> | undefined {
  const decoded = decodeFunctionData({ abi: guardedUniswapV3AdapterAbi, data });
  if (decoded.functionName === "setGuardConfig") {
    const [vault, cfg] = decoded.args;
    return {
      adapter,
      vault,
      mode: "set",
      config: {
        twapCheckDisabled: cfg.twapCheckDisabled,
        oracleCheckDisabled: cfg.oracleCheckDisabled,
        maxSpotTwapDeviationBps: Number(cfg.maxSpotTwapDeviationBps),
        maxSpotOracleDeviationBps: Number(cfg.maxSpotOracleDeviationBps),
        maxSlippageBps: Number(cfg.maxSlippageBps),
        twapWindow: Number(cfg.twapWindow),
      },
    };
  }
  if (decoded.functionName === "resetGuardConfig") {
    const [vault] = decoded.args;
    return { adapter, vault, mode: "reset" };
  }
  return undefined;
}

/**
 * Probes the vault's enabled adapters on-chain to detect whether a GuardedUniswapV3Adapter is active.
 * Plain adapters and networks without a guarded adapter return an honest "coming" state with no fake toggles.
 */
export async function probeVaultGuardSettings(
  client: Pick<PublicClient, "readContract">,
  config: ChainConfig,
  state: VaultState,
): Promise<GuardProbeState> {
  const enabledAdapters = state.adapters.filter((a) => a.enabled);
  const candidates = enabledAdapters.filter((a) => {
    const info = adapterInfo(config, a.address);
    return !info || info.kind === "uniswap-v3";
  });

  if (candidates.length === 0) {
    const firstPlain = enabledAdapters[0] ? adapterLabel(config, enabledAdapters[0].address) : undefined;
    return {
      status: "coming",
      plainAdapterLabel: firstPlain,
      detail: firstPlain
        ? `${POOL_SAFETY_UNAVAILABLE_LINE}. Your vault currently uses ${firstPlain}.`
        : `${POOL_SAFETY_UNAVAILABLE_LINE}. No guarded Uniswap adapter is enabled on this vault yet.`,
    };
  }

  let lastNonRevertError: unknown;
  for (const adapter of candidates) {
    try {
      const settings = await readGuardSettings(client, adapter.address, state.address);
      const profile = await readGuardProfile(client, adapter.address).catch(() => ({ oracleRequired: false }));
      return {
        status: "active",
        adapter: adapter.address,
        label: adapterLabel(config, adapter.address),
        settings,
        profile,
      };
    } catch (error) {
      // Plain UniswapV3Adapter has no guardSettings(address) function and reverts on static call.
      const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
      const looksLikeRevert =
        msg.includes("revert") ||
        msg.includes("returned no data") ||
        msg.includes("execution reverted") ||
        msg.includes("function selector");
      if (!looksLikeRevert) {
        lastNonRevertError = error;
      }
    }
  }

  if (lastNonRevertError) {
    return {
      status: "error",
      message:
        lastNonRevertError instanceof Error
          ? lastNonRevertError.message
          : "Could not read pool safety settings from the network.",
    };
  }

  const plainLabel = adapterLabel(config, candidates[0].address);
  return {
    status: "coming",
    plainAdapterLabel: plainLabel,
    detail: `${POOL_SAFETY_UNAVAILABLE_LINE}. Your vault currently uses the plain ${plainLabel}.`,
  };
}
