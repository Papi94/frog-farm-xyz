import { decodeFunctionData, type Address, type Hex } from "viem";
import { erc20Abi } from "@/abi";
import type { TokenInfo } from "@/config/chains";
import type { TokenView } from "./chainReads";
import type { DepositPreview } from "./deposit";
import { formatTokenAmount, parseAmount, shortAddress } from "./format";
import { describeRevert } from "./revert";
import { amountText } from "./tokens";

export type DepositAssetOption = {
  address: Address;
  symbol: string;
  decimals: number;
  /** True when whitelisted on the vault on-chain so Farmhands can trade it. */
  allowed: boolean;
  /** True when the token is part of this network's checked-in deployment config. */
  configured?: boolean;
  vaultBalance?: bigint;
  walletBalance?: bigint;
};

export type DepositDisabledCode =
  | "no-wallet"
  | "wrong-chain"
  | "unverified-vault"
  | "not-owner"
  | "no-token"
  | "not-whitelisted"
  | "invalid-amount"
  | "zero-amount"
  | "insufficient-balance"
  | "preparing";

export type DepositValidation =
  | { canSubmit: true; rawAmount: bigint; reason: undefined; code: undefined }
  | { canSubmit: false; rawAmount?: bigint; reason: string; code: DepositDisabledCode };

export type DepositFormCheckInput = {
  account?: Address;
  onChain: boolean;
  chainName: string;
  verified: boolean;
  isOwner: boolean;
  vaultOwner: Address;
  token?: DepositAssetOption;
  amount: string;
  preparing?: boolean;
  customAddressInvalid?: boolean;
  customLoading?: boolean;
};

/**
 * Pure validation for the vault deposit form. Always returns a plain-language reason whenever
 * the Deposit button cannot proceed so the owner never faces a silently disabled control.
 */
export function validateDepositForm(input: DepositFormCheckInput): DepositValidation {
  if (!input.account) {
    return { canSubmit: false, code: "no-wallet", reason: "Connect the vault owner's wallet to deposit." };
  }
  if (!input.onChain) {
    return { canSubmit: false, code: "wrong-chain", reason: `Switch your wallet to ${input.chainName} to deposit.` };
  }
  if (!input.verified) {
    return {
      canSubmit: false,
      code: "unverified-vault",
      reason: "Owner actions stay off until the vault's factory origin is verified.",
    };
  }
  if (!input.isOwner) {
    return {
      canSubmit: false,
      code: "not-owner",
      reason: `Connect the vault owner's wallet ${shortAddress(input.vaultOwner)} to deposit.`,
    };
  }
  if (input.customLoading) {
    return { canSubmit: false, code: "preparing", reason: "Checking token whitelist and wallet balance…" };
  }
  if (input.customAddressInvalid) {
    return { canSubmit: false, code: "no-token", reason: "Enter a valid whitelisted token contract address." };
  }
  if (!input.token) {
    return { canSubmit: false, code: "no-token", reason: "Choose a whitelisted token to deposit." };
  }
  if (!input.token.allowed) {
    return {
      canSubmit: false,
      code: "not-whitelisted",
      reason: `${input.token.symbol} is not on this vault's whitelist. Set permissions to whitelist it before depositing.`,
    };
  }
  if (input.preparing) {
    return { canSubmit: false, code: "preparing", reason: "Preparing exact review and simulation…" };
  }
  const trimmed = input.amount.trim();
  if (!trimmed) {
    return { canSubmit: false, code: "zero-amount", reason: "Enter an amount greater than zero." };
  }
  const raw = parseAmount(trimmed, input.token.decimals);
  if (raw === undefined) {
    return {
      canSubmit: false,
      code: "invalid-amount",
      reason: `Enter a plain decimal amount with up to ${input.token.decimals} decimal places.`,
    };
  }
  if (raw <= 0n) {
    return { canSubmit: false, code: "zero-amount", reason: "Enter an amount greater than zero." };
  }
  if (input.token.walletBalance !== undefined && raw > input.token.walletBalance) {
    return {
      canSubmit: false,
      code: "insufficient-balance",
      rawAmount: raw,
      reason: `Amount exceeds your wallet balance of ${amountText(input.token.walletBalance, input.token)}.`,
    };
  }
  return { canSubmit: true, rawAmount: raw, reason: undefined, code: undefined };
}

/**
 * Builds ERC-20 options for the deposit picker, showing chain-configured tokens alongside their live
 * vault whitelist status (`allowed`) plus any additional tokens already whitelisted on the vault.
 * Only options with `allowed === true` pass `validateDepositForm`.
 */
export function buildDepositTokenOptions(
  tokens: readonly TokenView[],
  walletBalances?: Record<string, bigint | undefined>,
  configTokens: readonly TokenInfo[] = [],
): DepositAssetOption[] {
  const byAddr = new Map<string, TokenView>(tokens.map((t) => [t.address.toLowerCase(), t]));
  const seen = new Set<string>();
  const result: DepositAssetOption[] = [];

  for (const cfg of configTokens) {
    const key = cfg.address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const live = byAddr.get(key);
    result.push({
      address: cfg.address,
      symbol: live?.symbol ?? cfg.symbol,
      decimals: live?.decimals ?? cfg.decimals,
      allowed: live?.config.allowed ?? false,
      configured: true,
      vaultBalance: live?.balance,
      walletBalance: walletBalances?.[key],
    });
  }

  for (const token of tokens) {
    const key = token.address.toLowerCase();
    if (seen.has(key) || !token.config.allowed || token.decimals === undefined) continue;
    seen.add(key);
    result.push({
      address: token.address,
      symbol: token.symbol,
      decimals: token.decimals,
      allowed: token.config.allowed,
      configured: false,
      vaultBalance: token.balance,
      walletBalance: walletBalances?.[key],
    });
  }

  return result;
}

/** Returns true when a quick-amount preset exceeds the connected wallet's known balance for this token. */
export function presetExceedsWalletBalance(preset: string, token?: Pick<DepositAssetOption, "decimals" | "walletBalance">): boolean {
  if (!token || token.walletBalance === undefined) return false;
  const raw = parseAmount(preset, token.decimals);
  return raw !== undefined && raw > token.walletBalance;
}

/** Formats the exact full wallet balance for the Deposit form's Max button. */
export function maxDepositInput(token?: Pick<DepositAssetOption, "decimals" | "walletBalance">): string | undefined {
  if (!token || token.walletBalance === undefined || token.walletBalance <= 0n) return undefined;
  return formatTokenAmount(token.walletBalance, token.decimals);
}

export type DepositPrepareFn = (selection: { kind: "erc20"; address: string }, amount: string) => Promise<DepositPreview>;
export type DepositSimulateFn = (preview: DepositPreview) => Promise<unknown>;

export type DepositReviewSubmission = {
  preview: DepositPreview;
  simulation: { ok: true } | { ok: false; error: string };
};

/**
 * Runs the deposit prepare + simulation path when the owner submits the Deposit form.
 * Always produces the exact preview before opening the review dialog and records whether
 * eth_call simulation succeeded so signing remains gated on a passing simulation.
 */
export async function submitDepositReview(opts: {
  prepare: DepositPrepareFn;
  simulate: DepositSimulateFn;
  tokenAddress: Address;
  amount: string;
}): Promise<DepositReviewSubmission> {
  const preview = await opts.prepare({ kind: "erc20", address: opts.tokenAddress }, opts.amount);
  try {
    await opts.simulate(preview);
    return { preview, simulation: { ok: true } };
  } catch (error) {
    return { preview, simulation: { ok: false, error: describeRevert(error) } };
  }
}

/**
 * Sends a reviewed deposit only after a successful simulation of that exact preview. The review dialog also gates its
 * Sign button on the simulation; this is the same rule enforced at the call site so no path can skip it.
 */
export async function sendReviewedDeposit(
  review: { preview: DepositPreview; simulationOk: boolean },
  send: (preview: DepositPreview) => Promise<Hex>,
): Promise<Hex> {
  if (!review.simulationOk) throw new Error("Simulate this exact deposit successfully before signing.");
  return send(review.preview);
}

export type DecodedDepositCall = {
  recipient: Address;
  rawAmount: bigint;
  /** True when the calldata pays exactly this vault the exact reviewed amount. */
  matchesReview: boolean;
};

/**
 * Decodes the reviewed ERC-20 calldata for the fine print, so the owner sees the recipient and raw amount read back
 * from the exact bytes they will sign. Display only: it never builds or changes the call.
 */
export function decodeDepositCall(preview: Pick<DepositPreview, "data" | "vault" | "amount">): DecodedDepositCall | undefined {
  try {
    const decoded = decodeFunctionData({ abi: erc20Abi, data: preview.data });
    if (decoded.functionName !== "transfer") return undefined;
    const [recipient, rawAmount] = decoded.args;
    return {
      recipient,
      rawAmount,
      matchesReview: recipient.toLowerCase() === preview.vault.toLowerCase() && rawAmount === preview.amount,
    };
  } catch {
    return undefined;
  }
}
