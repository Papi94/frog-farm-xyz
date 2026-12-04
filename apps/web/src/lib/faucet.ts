import { decodeErrorResult, encodeFunctionData, type Address, type Hex, type PublicClient } from "viem";
import { erc20Abi, testnetFaucetAbi } from "@/abi";
import { findToken, type ChainConfig, type TokenInfo } from "@/config/chains";
import { formatRawAmount, formatTokenAmount, formatUtc } from "./format";
import { revertData } from "./revert";

/**
 * Testnet token faucet (contracts/src/TestnetFaucet.sol). A claim sends the caller fixed amounts of the chain's two
 * demo tokens, once per address per cooldown (24 hours). The caller pays its own gas. Claim amounts, the cooldown,
 * and the pause flag are always read from the contract, never assumed.
 */

/** The faucet on a testnet, or undefined where none is configured. Mainnets never have one. */
export function faucetAddress(config: ChainConfig): Address | undefined {
  return config.testnet ? config.faucet : undefined;
}

export interface FaucetClaimCall {
  chainId: number;
  to: Address;
  data: Hex;
  value: 0n;
}

/** The exact `TestnetFaucet.claim()` transaction for the connected wallet to sign. */
export function buildFaucetClaim(config: ChainConfig): FaucetClaimCall {
  const to = faucetAddress(config);
  if (!to) throw new Error(`No test token faucet is configured on ${config.name}.`);
  return { chainId: config.id, to, data: encodeFunctionData({ abi: testnetFaucetAbi, functionName: "claim" }), value: 0n };
}

export interface FaucetPayout {
  token: Address;
  /** Raw units sent per claim. Zero means this token is not paid out. */
  amount: bigint;
  /** The faucet's current balance of the token. */
  balance: bigint;
  /** Matching configured token for symbol and decimals, if any. */
  info?: TokenInfo;
}

export interface FaucetReads {
  paused: boolean;
  /** Block timestamp of the account's last claim, or 0 if it never claimed. */
  lastClaim: bigint;
  cooldownSeconds: bigint;
  payouts: readonly [FaucetPayout, FaucetPayout];
}

export type FaucetClaimState =
  | { status: "ready" }
  | { status: "paused" }
  | { status: "cooldown"; nextClaimAt: bigint; secondsLeft: bigint }
  | { status: "empty"; payout: FaucetPayout };

export interface FaucetStatus extends FaucetReads {
  faucet: Address;
  account: Address;
  /** Earliest claim time in unix seconds; 0 if the account never claimed. */
  nextClaimAt: bigint;
  state: FaucetClaimState;
}

/**
 * Whether a claim would pass now, in the order the contract checks: pause, cooldown, then each token's balance.
 * `nowSeconds` should be close to chain time; a claim exactly at `nextClaimAt` succeeds.
 */
export function faucetClaimState(reads: FaucetReads, nowSeconds: bigint): { nextClaimAt: bigint; state: FaucetClaimState } {
  const nextClaimAt = reads.lastClaim === 0n ? 0n : reads.lastClaim + reads.cooldownSeconds;
  if (reads.paused) return { nextClaimAt, state: { status: "paused" } };
  if (nowSeconds < nextClaimAt) {
    return { nextClaimAt, state: { status: "cooldown", nextClaimAt, secondsLeft: nextClaimAt - nowSeconds } };
  }
  const short = reads.payouts.find((payout) => payout.balance < payout.amount);
  if (short) return { nextClaimAt, state: { status: "empty", payout: short } };
  return { nextClaimAt, state: { status: "ready" } };
}

/** Reads everything the claim card needs for `account`: payouts, faucet balances, last claim, cooldown, pause. */
export async function readFaucetStatus(
  client: Pick<PublicClient, "readContract">,
  config: ChainConfig,
  account: Address,
  nowSeconds: bigint = BigInt(Math.floor(Date.now() / 1000)),
): Promise<FaucetStatus> {
  const faucet = faucetAddress(config);
  if (!faucet) throw new Error(`No test token faucet is configured on ${config.name}.`);
  const read = <const F extends "paused" | "COOLDOWN" | "tokenA" | "tokenB" | "amountA" | "amountB">(functionName: F) =>
    client.readContract({ abi: testnetFaucetAbi, address: faucet, functionName });
  const [paused, lastClaim, cooldownSeconds, tokenA, tokenB, amountA, amountB] = await Promise.all([
    read("paused"),
    client.readContract({ abi: testnetFaucetAbi, address: faucet, functionName: "lastClaim", args: [account] }),
    read("COOLDOWN"),
    read("tokenA"),
    read("tokenB"),
    read("amountA"),
    read("amountB"),
  ]);
  const [balanceA, balanceB] = await Promise.all(
    [tokenA, tokenB].map((token) => client.readContract({ abi: erc20Abi, address: token, functionName: "balanceOf", args: [faucet] })),
  );
  const reads: FaucetReads = {
    paused,
    lastClaim,
    cooldownSeconds,
    payouts: [
      { token: tokenA, amount: amountA, balance: balanceA, info: findToken(config, tokenA) },
      { token: tokenB, amount: amountB, balance: balanceB, info: findToken(config, tokenB) },
    ],
  };
  return { faucet, account, ...reads, ...faucetClaimState(reads, nowSeconds) };
}

/** One payout as text, for example `1000 tUSDC`. */
export function formatPayout(payout: FaucetPayout): string {
  return payout.info
    ? formatTokenAmount(payout.amount, payout.info.decimals, payout.info.symbol)
    : formatRawAmount(payout.amount, undefined);
}

/** Plain-language message for a faucet revert from a simulation or a failed claim, or undefined if not a faucet error. */
export function faucetErrorMessage(error: unknown, config?: ChainConfig): string | undefined {
  const data = revertData(error);
  if (!data) return undefined;
  try {
    const decoded = decodeErrorResult({ abi: testnetFaucetAbi, data });
    switch (decoded.errorName) {
      case "ClaimTooSoon":
        return `This wallet already claimed test tokens. It can claim again after ${formatUtc(decoded.args[0])}.`;
      case "EnforcedPause":
        return "The faucet is paused. Try again later.";
      case "FaucetEmpty": {
        const token = config ? findToken(config, decoded.args[0]) : undefined;
        return `The faucet is out of ${token?.symbol ?? decoded.args[0]}. Try again later.`;
      }
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}
