import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import {
  DEFAULT_MAX_FEED_AGE_SECONDS,
  DEFAULT_SPREAD_BPS,
  MAX_TOKEN_SPREAD_BPS,
  type ChainConfig,
} from "@/config/chains";
import type { VaultState } from "./chainReads";
import { HOSTED_OPERATOR_CUSTOM_ERROR } from "./currentSettingsState";
import { parseAmount } from "./format";
import type { HireSettingsDraft } from "./hireSettings";
import { encodeSingleHop, encodeTokenPair, encodeV4PoolKey, routeHash } from "./route";
import type { GrantParamsInput, SetupInput } from "./vaultCalls";
import { buildWizardSetup, routesByHash, wizardExpiry, type WindowChoice, type WizardForm } from "./wizard";

export interface CustomBasketSetupInput {
  config: ChainConfig;
  state: VaultState;
  account?: Address;
  operator?: Address;
  draft: HireSettingsDraft;
  advancedForm: WizardForm;
  advancedConfirmed: boolean;
  nowSeconds: bigint;
}

export interface CustomBasketSetupResult {
  input?: SetupInput;
  errors: string[];
  warnings: string[];
  routeMap: Map<string, Hex>;
}

export type CustomOperatorValidation =
  | { valid: true; address: Address }
  | { valid: false; error: string; isHostedOperator?: boolean };

/**
 * Validates an outside/custom operator address. Rejects invalid, zero, owner, vault, and
 * Frog Farm's own configured hosted operator address so the custom path cannot bypass the
 * one-hosted-Farmhand guard.
 */
export function validateCustomOperatorAddress(input: {
  rawAddress: string;
  vault: Address;
  account?: Address;
  hostedOperator?: Address;
}): CustomOperatorValidation {
  const trimmed = input.rawAddress.trim();
  if (!trimmed || !isAddress(trimmed, { strict: false })) {
    return { valid: false, error: "Enter a valid operator address different from your wallet and vault." };
  }
  const address = getAddress(trimmed);
  if (address.toLowerCase() === zeroAddress) {
    return { valid: false, error: "Enter a valid operator address different from your wallet and vault." };
  }
  if (input.hostedOperator && address.toLowerCase() === input.hostedOperator.toLowerCase()) {
    return { valid: false, isHostedOperator: true, error: HOSTED_OPERATOR_CUSTOM_ERROR };
  }
  if (
    address.toLowerCase() === input.vault.toLowerCase() ||
    (input.account && address.toLowerCase() === input.account.toLowerCase())
  ) {
    return { valid: false, error: "Enter a valid operator address different from your wallet and vault." };
  }
  return { valid: true, address };
}

/**
 * Builds the custom / Bring-your-own-agent setup multicall from the Hire draft + Advanced token settings.
 * Enforces explicit confirmations for both spreads above 100 bps (`advancedConfirmed`) and disabled
 * Chainlink oracle checks (`row.confirmDisable`) across single-asset and multi-asset baskets.
 */
export function buildCustomBasketSetup({
  config,
  state,
  account,
  operator,
  draft,
  advancedForm,
  advancedConfirmed,
  nowSeconds,
}: CustomBasketSetupInput): CustomBasketSetupResult {
  if (!operator) {
    return { errors: ["Enter a valid operator address."], warnings: [], routeMap: new Map() };
  }
  if (config.farmhandOperator && operator.toLowerCase() === config.farmhandOperator.toLowerCase()) {
    return { errors: [HOSTED_OPERATOR_CUSTOM_ERROR], warnings: [], routeMap: new Map() };
  }

  const usedAddrs = new Set([
    ...(draft.stableAddress ? [draft.stableAddress.toLowerCase()] : []),
    ...draft.basket.map((b) => b.address.toLowerCase()),
  ]);

  const confirmationErrors: string[] = [];
  for (const row of advancedForm.tokens) {
    if (!usedAddrs.has(row.address.toLowerCase())) continue;
    if (row.disableOracle) {
      if (!row.confirmDisable) {
        confirmationErrors.push(`${row.symbol}: confirm disabling the Chainlink price check under Advanced.`);
      }
      continue;
    }
    const spreadRaw = row.spreadBps.trim();
    const spread = spreadRaw === "" ? DEFAULT_SPREAD_BPS : Number(spreadRaw);
    if (!Number.isInteger(spread) || spread < 0 || spread > MAX_TOKEN_SPREAD_BPS) {
      confirmationErrors.push(`${row.symbol}: enter a whole spread between 0 and ${MAX_TOKEN_SPREAD_BPS} bps.`);
    } else if (spread > DEFAULT_SPREAD_BPS && !advancedConfirmed) {
      confirmationErrors.push(`Confirm Advanced price settings to use more than ${DEFAULT_SPREAD_BPS} bps for ${row.symbol}.`);
    }
  }
  if (confirmationErrors.length > 0) {
    return { errors: confirmationErrors, warnings: [], routeMap: new Map() };
  }

  const windowChoice: WindowChoice =
    draft.windowHours === 1 ? "1h" : draft.windowHours === 6 ? "6h" : draft.windowHours === 24 ? "24h" : "custom";

  // Single-asset basket reuses buildWizardSetup so every route & validation rule matches verbatim.
  if (draft.basket.length === 1 && draft.stableAddress) {
    const only = draft.basket[0];
    const synced = structuredClone(advancedForm);
    synced.grant.operator = operator;
    synced.grant.stableToken = draft.stableAddress;
    synced.grant.stockToken = only.address;
    synced.grant.expiryDays = String(draft.expiryDays);
    synced.grant.buy = {
      enabled: true,
      perTrade: only.buyCap,
      budget: only.buyBudget,
      maxExecutions: String(draft.maxTradesPerWindow),
      window: windowChoice,
      customWindowHours: String(draft.windowHours),
    };
    synced.grant.sell = {
      enabled: draft.farmhand !== "trench-digger",
      perTrade: only.sellCap,
      budget: only.sellBudget,
      maxExecutions: String(draft.maxTradesPerWindow),
      window: windowChoice,
      customWindowHours: String(draft.windowHours),
    };
    const used = new Set([draft.stableAddress.toLowerCase(), only.address.toLowerCase()]);
    for (const row of synced.tokens) {
      row.include = used.has(row.address.toLowerCase());
    }
    const built = buildWizardSetup(synced, {
      nowSeconds,
      config,
      owner: account,
      vault: state.address,
      existingAllowedTokens: new Set(state.tokens.filter((t) => t.config.allowed).map((t) => t.address.toLowerCase())),
      existingEnabledAdapters: new Set(state.adapters.filter((a) => a.enabled).map((a) => a.address.toLowerCase())),
    });
    return {
      input: built.input,
      errors: built.errors,
      warnings: built.warnings,
      routeMap: routesByHash(built.grants),
    };
  }

  // Multi-asset basket (2 to 12 assets): whitelist every basket token + stable and create per-asset grants in one multicall.
  const errors: string[] = [];
  const warnings: string[] = [];
  const routeMap = new Map<string, Hex>();
  const adapterAddr = advancedForm.adapter.trim();
  if (!isAddress(adapterAddr, { strict: false })) {
    errors.push("Adapter: choose a valid swap adapter address under Advanced.");
    return { errors, warnings, routeMap };
  }
  const adapter = getAddress(adapterAddr);
  const stableAddr = draft.stableAddress ? getAddress(draft.stableAddress) : undefined;
  if (!stableAddr) {
    errors.push("Choose a stable token.");
    return { errors, warnings, routeMap };
  }
  const expiry = wizardExpiry(String(draft.expiryDays), nowSeconds);
  if (!expiry) {
    errors.push("Enter a valid expiry in days.");
    return { errors, warnings, routeMap };
  }

  const tokenInputs: SetupInput["tokens"] = [];
  for (const row of advancedForm.tokens) {
    if (!usedAddrs.has(row.address.toLowerCase())) continue;
    if (!row.disableOracle && !isAddress(row.feed.trim(), { strict: false })) {
      errors.push(`${row.symbol}: enter a Chainlink USD feed under Advanced.`);
      continue;
    }
    const spread = Number(row.spreadBps || DEFAULT_SPREAD_BPS);
    const maxAge = Math.round(Number(row.maxAgeHours || DEFAULT_MAX_FEED_AGE_SECONDS / 3600) * 3600);
    if (row.disableOracle) {
      warnings.push(`${row.symbol}: Chainlink price check is off. Trades use your slippage limit below a fresh venue quote.`);
    }
    tokenInputs.push({
      token: getAddress(row.address),
      config: {
        allowed: true,
        oracleCheckDisabled: row.disableOracle,
        // A feed the owner entered stays configured with the check off, so the token is still priced for display.
        feed: row.disableOracle && !isAddress(row.feed.trim(), { strict: false })
          ? "0x0000000000000000000000000000000000000000" : getAddress(row.feed.trim()),
        maxSpreadBps: spread,
        maxStaleness: maxAge,
      },
    });
  }

  const stableRow = advancedForm.tokens.find((t) => t.address.toLowerCase() === stableAddr.toLowerCase());
  const stableDecimals = stableRow?.decimals ?? 6;
  const windowSeconds = Math.max(60, Math.round(draft.windowHours * 3600));
  const maxExecutionsPerWindow = Math.max(1, Math.round(draft.maxTradesPerWindow));
  const grants: GrantParamsInput[] = [];

  const encodeRouteFor = (tokenIn: Address, tokenOut: Address): Hex | undefined => {
    if (advancedForm.grant.routeEncoding === "token-pair") {
      const bytes = encodeTokenPair(tokenIn, tokenOut);
      const h = routeHash(bytes);
      routeMap.set(h, bytes);
      return h;
    }
    if (advancedForm.grant.routeEncoding === "uniswap-v4-poolkey") {
      const pool = config.uniswapV4?.pools[advancedForm.grant.v4Pool];
      if (!pool) return undefined;
      const bytes = encodeV4PoolKey(pool.key);
      const h = routeHash(bytes);
      routeMap.set(h, bytes);
      return h;
    }
    const bytes = encodeSingleHop(tokenIn, advancedForm.grant.fee, tokenOut);
    const h = routeHash(bytes);
    routeMap.set(h, bytes);
    return h;
  };

  for (const item of draft.basket) {
    const assetAddr = getAddress(item.address);
    const buyPer = parseAmount(item.buyCap, stableDecimals);
    const buyTotal = parseAmount(item.buyBudget, stableDecimals);
    const buyHash = encodeRouteFor(stableAddr, assetAddr);
    if (!buyPer || !buyTotal || !buyHash) {
      errors.push(`${item.symbol}: enter valid buy cap and budget.`);
      continue;
    }
    grants.push({
      operator,
      adapter,
      tokenIn: stableAddr,
      tokenOut: assetAddr,
      maxAmountPerTrade: buyPer,
      totalBudget: buyTotal,
      expiry,
      routeHashes: [buyHash],
      windowSeconds,
      maxExecutionsPerWindow,
    });

    if (draft.farmhand !== "trench-digger") {
      const sellPer = parseAmount(item.sellCap, item.decimals);
      const sellTotal = parseAmount(item.sellBudget, item.decimals);
      const sellHash = encodeRouteFor(assetAddr, stableAddr);
      if (!sellPer || !sellTotal || !sellHash) {
        errors.push(`${item.symbol}: enter valid sell cap and budget.`);
        continue;
      }
      grants.push({
        operator,
        adapter,
        tokenIn: assetAddr,
        tokenOut: stableAddr,
        maxAmountPerTrade: sellPer,
        totalBudget: sellTotal,
        expiry,
        routeHashes: [sellHash],
        windowSeconds,
        maxExecutionsPerWindow,
      });
    }
  }

  if (errors.length > 0 || grants.length === 0) return { errors, warnings, routeMap };
  return {
    input: {
      adapter,
      adapterEnabled: true,
      tokens: tokenInputs,
      grants,
    },
    errors,
    warnings,
    routeMap,
  };
}
