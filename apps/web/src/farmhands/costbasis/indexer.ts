import { isAddress, isHex, maxUint256, type Address, type Hex } from "viem";
import type { ChainConfig } from "@/config/chains";
import { checkIndexerChain, readIndexerJson } from "@/lib/reports/indexer";
import { exact } from "@/lib/reports/json";
import { fillFingerprint } from "./costbasis";

const MAX_FILL_GRANTS = 16;
const FILLS_PAGE_SIZE = 200;
const MAX_FILLS = 20_000;
const MAX_FILLS_PAGE_BYTES = 256 * 1024;
const FILLS_READ_TIMEOUT_MS = 15_000;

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

function parsePage(value: unknown, vault: Address, grants: string[], offset: number) {
  if (!exact(value, ["vault", "grants", "indexedBlock", "fromBlock", "count", "lastBlock", "fingerprint", "byGrant", "fills", "nextOffset"]) ||
      address(value.vault) !== vault.toLowerCase() || !Array.isArray(value.grants) || value.grants.length !== grants.length ||
      !value.grants.every((id: unknown, index) => id === grants[index]) || !Array.isArray(value.fills) ||
      !Array.isArray(value.byGrant) || value.byGrant.length !== grants.length) invalid();

  const indexedBlock = BigInt(uint(value.indexedBlock));
  const fromBlock = BigInt(uint(value.fromBlock));
  const lastBlock = BigInt(uint(value.lastBlock));
  const count = uint(value.count);
  const fingerprint = hash(value.fingerprint);
  if (count > MAX_FILLS) throw new Error("The fills ledger exceeds the browser’s read limit.");
  const end = offset + value.fills.length;
  const nextOffset = end < count ? end : null;
  if (value.fills.length !== Math.min(FILLS_PAGE_SIZE, count - offset) || value.nextOffset !== nextOffset || fromBlock > indexedBlock) invalid();
  const byGrant = value.byGrant.map((entry: unknown, index): GrantTotals => {
    if (!exact(entry, ["grantId", "count", "amountIn", "amountOut"]) || entry.grantId !== grants[index]) invalid();
    return { grantId: grants[index], count: uint(entry.count), amountIn: raw(entry.amountIn), amountOut: raw(entry.amountOut) };
  });
  const fills = value.fills.map((entry: unknown): LedgerFill => {
    if (!exact(entry, ["grantId", "tokenIn", "tokenOut", "amountIn", "amountOut", "block", "blockTime", "txHash", "logIndex"]) ||
        typeof entry.grantId !== "string" || !grants.includes(entry.grantId)) invalid();
    const block = BigInt(uint(entry.block));
    const logIndex = uint(entry.logIndex);
    const amountIn = raw(entry.amountIn);
    const amountOut = raw(entry.amountOut);
    if (block < fromBlock || block > indexedBlock || amountIn > maxUint256 || amountOut > maxUint256) invalid();
    return { grantId: entry.grantId, block, logIndex, amountIn, amountOut, tokenIn: address(entry.tokenIn),
      tokenOut: address(entry.tokenOut), blockTime: BigInt(uint(entry.blockTime)), txHash: hash(entry.txHash) };
  });
  return { ledger: { vault, grants, indexedBlock, fromBlock, lastBlock, count, fingerprint, byGrant, fills }, nextOffset };
}

function verifyLedger(ledger: FillsLedger): void {
  const sums = new Map(ledger.grants.map((grantId) => [grantId, { grantId, count: 0, amountIn: 0n, amountOut: 0n }]));
  let previous: LedgerFill | undefined;
  for (const fill of ledger.fills) {
    if (previous && (fill.block < previous.block || (fill.block === previous.block && fill.logIndex <= previous.logIndex))) invalid();
    const total = sums.get(fill.grantId)!;
    total.count++;
    total.amountIn += fill.amountIn;
    total.amountOut += fill.amountOut;
    previous = fill;
  }
  const calculated = { count: ledger.fills.length, fingerprint: fillFingerprint(ledger.fills.map(({ txHash }) => txHash)), byGrant: [...sums.values()] };
  // The /fills handler returns the store ledger as-is. The store sets lastBlock only when it appends a fill,
  // so a known fromBlock does not change the empty ledger's zero lastBlock.
  if ((previous?.block ?? 0n) !== ledger.lastBlock || !sameFillTotals(calculated, ledger)) invalid();
}

/** Collect the chain's paged fills ledger and verify its totals across all pages. */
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
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(FILLS_READ_TIMEOUT_MS)]);
  await checkIndexerChain(base, config.id, deadline);
  const path = `/v1/vaults/${vault}/fills?grants=${grants.join(",")}&limit=${FILLS_PAGE_SIZE}`;
  let anchor: FillsLedger | undefined;
  const fills: LedgerFill[] = [];
  let offset = 0;
  for (;;) {
    const value = await readIndexerJson(base, `${path}&offset=${offset}`, MAX_FILLS_PAGE_BYTES, deadline, { allowMissingEndpoint: true });
    if (value === undefined) {
      if (anchor) invalid();
      return undefined;
    }
    const { ledger, nextOffset } = parsePage(value, vault, grants, offset);
    if (anchor && (ledger.indexedBlock < anchor.indexedBlock || ledger.fromBlock !== anchor.fromBlock ||
        ledger.lastBlock !== anchor.lastBlock || !sameFillTotals(ledger, anchor))) {
      throw new Error("The fills ledger changed while it was loading. Try again.");
    }
    anchor = ledger;
    fills.push(...ledger.fills);
    if (nextOffset === null) {
      const complete = { ...ledger, fills };
      verifyLedger(complete);
      return complete;
    }
    offset = nextOffset;
  }
}
