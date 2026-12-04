import { isAddress, isHex, maxUint256, type Address, type Hex } from "viem";
import type { ChainConfig } from "@/config/chains";
import { checkIndexerChain, readIndexerJson } from "@/lib/reports/indexer";
import { exact } from "@/lib/reports/json";
import { fillFingerprint } from "./costbasis";

const MAX_FILLS_BYTES = 2 * 1024 * 1024;
const MAX_FILL_GRANTS = 16;

export type GrantTotals = { grantId: string; count: number; amountIn: bigint; amountOut: bigint };
export type LedgerFill = {
  grantId: string; tokenIn: Address; tokenOut: Address; amountIn: bigint; amountOut: bigint;
  block: bigint; blockTime: bigint; logIndex: number; txHash: Hex;
};
export type BasisCheckpoint = { count: number; fingerprint: Hex; byGrant: readonly GrantTotals[] };
export type FillsLedger = BasisCheckpoint & {
  vault: Address; grants: readonly string[]; indexedBlock: bigint; fromBlock: bigint; lastBlock: bigint; fills: readonly LedgerFill[];
};

function invalid(): never {
  throw new Error("The indexer returned an inconsistent fills ledger.");
}

function uint(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}

function raw(value: unknown): bigint {
  if (typeof value !== "string" || value.length > 128 || !/^(?:0|[1-9][0-9]*)(?![\s\S])/.test(value)) invalid();
  return BigInt(value);
}

function address(value: unknown): Address {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) invalid();
  return value.toLowerCase() as Address;
}

function hash(value: unknown): Hex {
  if (typeof value !== "string" || !isHex(value, { strict: true }) || value.length !== 66) invalid();
  return value.toLowerCase() as Hex;
}

export function sameFillTotals(first: BasisCheckpoint, second: BasisCheckpoint): boolean {
  if (first.count !== second.count || first.fingerprint.toLowerCase() !== second.fingerprint.toLowerCase() ||
      first.byGrant.length !== second.byGrant.length) return false;
  const comparison = new Map(second.byGrant.map((total) => [total.grantId, total]));
  return first.byGrant.every(({ grantId, count, amountIn, amountOut }) => {
    const total = comparison.get(grantId);
    return total?.count === count && total.amountIn === amountIn && total.amountOut === amountOut;
  });
}

function parseLedger(value: unknown, vault: Address, grants: string[]): FillsLedger {
  if (!exact(value, ["vault", "grants", "indexedBlock", "fromBlock", "count", "lastBlock", "fingerprint", "byGrant", "fills"]) ||
      address(value.vault) !== vault.toLowerCase() || !Array.isArray(value.grants) || value.grants.length !== grants.length ||
      !value.grants.every((id: unknown, index) => id === grants[index]) || !Array.isArray(value.fills) ||
      !Array.isArray(value.byGrant) || value.byGrant.length !== grants.length) invalid();

  const indexedBlock = BigInt(uint(value.indexedBlock));
  const fromBlock = BigInt(uint(value.fromBlock));
  const lastBlock = BigInt(uint(value.lastBlock));
  const count = uint(value.count);
  const fingerprint = hash(value.fingerprint);
  const byGrant = value.byGrant.map((entry: unknown, index): GrantTotals => {
    if (!exact(entry, ["grantId", "count", "amountIn", "amountOut"]) || entry.grantId !== grants[index]) invalid();
    return { grantId: grants[index], count: uint(entry.count), amountIn: raw(entry.amountIn), amountOut: raw(entry.amountOut) };
  });
  const sums = new Map(grants.map((grantId) => [grantId, { grantId, count: 0, amountIn: 0n, amountOut: 0n }]));
  const fills: LedgerFill[] = [];
  for (const entry of value.fills as unknown[]) {
    if (!exact(entry, ["grantId", "tokenIn", "tokenOut", "amountIn", "amountOut", "block", "blockTime", "txHash", "logIndex"]) ||
        typeof entry.grantId !== "string") invalid();
    const total = sums.get(entry.grantId);
    if (!total) invalid();
    const block = BigInt(uint(entry.block));
    const logIndex = uint(entry.logIndex);
    const amountIn = raw(entry.amountIn);
    const amountOut = raw(entry.amountOut);
    const previous = fills.at(-1);
    if (block < fromBlock || block > indexedBlock || amountIn > maxUint256 || amountOut > maxUint256 ||
        (previous && (block < previous.block || (block === previous.block && logIndex <= previous.logIndex)))) invalid();
    fills.push({ grantId: entry.grantId, block, logIndex, amountIn, amountOut, tokenIn: address(entry.tokenIn),
      tokenOut: address(entry.tokenOut), blockTime: BigInt(uint(entry.blockTime)), txHash: hash(entry.txHash) });
    total.count++;
    total.amountIn += amountIn;
    total.amountOut += amountOut;
  }
  const calculated = { count: fills.length, fingerprint: fillFingerprint(fills.map(({ txHash }) => txHash)), byGrant: [...sums.values()] };
  if ((fills.at(-1)?.block ?? 0n) !== lastBlock || fromBlock > indexedBlock || !sameFillTotals(calculated, { count, fingerprint, byGrant })) invalid();
  return { vault, grants, indexedBlock, fromBlock, lastBlock, count, fingerprint, byGrant, fills };
}

/** Fetch the chain's unpaged fills ledger. Missing endpoints or unknown vaults have no ledger. */
export async function readFillsLedger(
  config: Pick<ChainConfig, "id" | "indexerUrl">, vault: Address, grantIds: readonly bigint[], signal: AbortSignal,
): Promise<FillsLedger | undefined> {
  if (!config.indexerUrl) return undefined;
  if (!isAddress(vault, { strict: false }) || grantIds.length < 1 || grantIds.length > MAX_FILL_GRANTS ||
      new Set(grantIds).size !== grantIds.length || grantIds.some((id) => id < 0n || id > maxUint256)) {
    throw new Error("Choose a vault and 1–16 distinct grant IDs.");
  }
  const grants = [...grantIds].sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map(String);
  const base = new URL(config.indexerUrl);
  await checkIndexerChain(base, config.id, signal);
  const value = await readIndexerJson(base, `/v1/vaults/${vault}/fills?grants=${grants.join(",")}`, MAX_FILLS_BYTES, signal);
  return value === undefined ? undefined : parseLedger(value, vault, grants);
}
