import { createPublicClient, decodeFunctionResult, encodeFunctionData, http, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { uniswapV3AdapterAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import type { BuiltGrant } from "@/farmhands/stockTrader";
import { amountText, type TokenMeta } from "./tokens";
import { buildFloorSimulation, decodeFloorSimulation, type FloorResult, type VaultCall } from "./vaultCalls";

const quoterV2Abi = parseAbi([
  "function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
]);
const MAX_WAIT_MS = 5_000;

/**
 * passes or blocked: the quote compared with the vault's oracle floor. price-check-off: the vault has no floor for the
 * pair, so a Farmhand bounds the trade by this quote less the owner's slippage limit; the route is usable. unavailable:
 * no quote or no usable floor, so a Farmhand holds rather than trade blind.
 */
type QuoteCheck =
  | { kind: "passes" | "blocked"; input: bigint; quote: bigint; floor: bigint }
  | { kind: "price-check-off"; input: bigint; quote: bigint }
  | { kind: "unavailable"; input: bigint };
export type RouteAvailability = {
  side: BuiltGrant["side"];
  tokenIn: Address;
  tokenOut: Address;
  cap: QuoteCheck;
  small?: QuoteCheck;
};

async function compare(input: bigint, quote: (input: bigint) => Promise<bigint>, floor: (input: bigint) => Promise<FloorResult>): Promise<QuoteCheck> {
  try {
    const [quoted, guard] = await Promise.all([quote(input), floor(input)]);
    if (quoted <= 0n) return { kind: "unavailable", input };
    if (!guard.oracleChecked) return { kind: "price-check-off", input, quote: quoted };
    if (guard.floor <= 0n) return { kind: "unavailable", input };
    return { kind: quoted >= guard.floor ? "passes" : "blocked", input, quote: quoted, floor: guard.floor };
  } catch {
    return { kind: "unavailable", input };
  }
}

export async function checkRouteAvailability(
  grant: BuiltGrant,
  quote: (input: bigint) => Promise<bigint>,
  floor: (input: bigint) => Promise<FloorResult>,
  smallInput?: bigint,
): Promise<RouteAvailability> {
  const { tokenIn, tokenOut, maxAmountPerTrade } = grant.params;
  const cap = await compare(maxAmountPerTrade, quote, floor);
  const small = cap.kind === "blocked" && grant.side === "sell" && smallInput && smallInput < maxAmountPerTrade
    ? await compare(smallInput, quote, floor) : undefined;
  return { side: grant.side, tokenIn, tokenOut, cap, small };
}

export async function quoteV3Path(client: Pick<PublicClient, "call">, quoter: Address, route: Hex, input: bigint, blockNumber: bigint) {
  const data = encodeFunctionData({ abi: quoterV2Abi, functionName: "quoteExactInput", args: [route, input] });
  const result = await client.call({ to: quoter, data, blockNumber });
  if (!result.data) throw new Error("Empty QuoterV2 response.");
  return decodeFunctionResult({ abi: quoterV2Abi, functionName: "quoteExactInput", data: result.data })[0];
}

type SetupCheck = {
  config: ChainConfig;
  owner: Address;
  vault: Address;
  firstGrantId: bigint;
  setupCalls: readonly VaultCall[];
  grants: readonly BuiltGrant[];
};

/** Read one fixed block with the configured router and QuoterV2. Every call in this check is an eth_call. */
export async function checkSetupRouteAvailability({ config, owner, vault, firstGrantId, setupCalls, grants }: SetupCheck): Promise<RouteAvailability[]> {
  const uniswap = config.uniswapV3;
  const adapter = config.adapters.find(({ kind }) => kind === "uniswap-v3");
  if (config.id !== 84532 || !uniswap || !adapter) return [];
  const routes = grants.map((grant, index) => ({ grant, id: firstGrantId + BigInt(index) })).filter(({ grant }) =>
    grant.encoding === "uniswap-v3-path" && grant.params.adapter.toLowerCase() === adapter.address.toLowerCase());
  if (!routes.length) return [];

  const unavailable = (): RouteAvailability[] => routes.map(({ grant }) => ({
    side: grant.side, tokenIn: grant.params.tokenIn, tokenOut: grant.params.tokenOut,
    cap: { kind: "unavailable", input: grant.params.maxAmountPerTrade },
  }));
  const client = createPublicClient({ transport: http(config.rpcUrl, { timeout: 2_000, retryCount: 0 }), cacheTime: 0 });
  const run = async () => {
    try {
      const blockNumber = await client.getBlockNumber();
      const router = await client.readContract({
        address: adapter.address, abi: uniswapV3AdapterAbi, functionName: "router", blockNumber,
      });
      if (router.toLowerCase() !== uniswap.swapRouter02.toLowerCase()) return unavailable();
      return await Promise.all(routes.map(({ grant, id }) => {
        const decimals = config.tokens.find(({ address }) => address.toLowerCase() === grant.params.tokenIn.toLowerCase())?.decimals;
        const sample = decimals !== undefined && decimals >= 3 ? 10n ** BigInt(decimals - 3) : undefined;
        return checkRouteAvailability(grant, (input) => quoteV3Path(client, uniswap.quoterV2, grant.route, input, blockNumber), async (input) => {
          const sim = buildFloorSimulation(setupCalls, [{ ...grant.params, maxAmountPerTrade: input }], id);
          const result = await client.call({ account: owner, to: vault, data: sim.data, blockNumber });
          if (!result.data) throw new Error("Empty floor simulation.");
          return decodeFloorSimulation(result.data, sim.floorOffset)[0];
        }, sample);
      }));
    } catch {
      return unavailable();
    }
  };
  return withRouteDeadline(run(), unavailable, MAX_WAIT_MS);
}

export async function withRouteDeadline<T>(read: Promise<T>, fallback: () => T, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback()), timeoutMs); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function routeAvailabilityText(result: RouteAvailability, input: TokenMeta, output: TokenMeta): string {
  const { side, cap, small } = result;
  const label = side === "buy" ? "Buys" : "Sells";
  const amount = amountText(cap.input, input);
  switch (cap.kind) {
    case "blocked": {
      const reason = `quote ${amountText(cap.quote, output)} < floor ${amountText(cap.floor, output)}`;
      return small?.kind === "passes"
        ? `${label}: small size passed at ${amountText(small.input, input)}. Price check blocks the ${amount} cap right now (${reason}).`
        : `${label}: blocked by price check at ${amount} right now (${reason}).`;
    }
    case "passes": return `${label}: quote meets price check at the ${amount} cap right now (quote ${amountText(cap.quote, output)}, floor ${amountText(cap.floor, output)}).`;
    case "price-check-off": return `${label}: price check is off for this route. Quote ${amountText(cap.quote, output)} at the ${amount} cap right now; trades use your slippage limit below a fresh quote.`;
    case "unavailable": return `${label}: could not verify the quote against the price check at ${amount}.`;
  }
}
