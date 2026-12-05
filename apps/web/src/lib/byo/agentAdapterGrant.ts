import {
  decodeAbiParameters,
  getAddress,
  keccak256,
  parseUnits,
  size,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { frogVaultAbi } from "@/abi";
import { DEFAULT_SPREAD_BPS, type ChainConfig } from "@/config/chains";
import { runAdapterChecks, scanOpcodes, unreviewedAllowed, type AdapterCheckReport } from "../adapterChecks";
import { readUsd } from "../chainReads";
import type { IndexedAdapter } from "../enabledAdapters";
import { shortAddress } from "../format";
import { PERMIT_PRESETS } from "../permit";
import { same } from "../reports/envelopes";
import { decodeV3Path } from "../route";
import { readAdapterRisk, verifyAdapterProposalRequest, type AdapterRiskInputs } from "./adapterProposal";
import { decodeFragment, encodeProposalRequestFragment, type GrantFields, type ProposalRequestWire } from "./bundle";
import { blocked, type Blocked } from "./risk";

/**
 * Grants that name an adapter Frog Farm has not reviewed (BYO-AGENT-SPEC section 7, tier 2). Such a grant is accepted
 * only when all of these hold, each read live by the browser:
 * - the chain is a testnet;
 * - the owner already enabled the adapter on this vault;
 * - it still passes checks a to e, and its code is the code that was enabled;
 * - every route is one of the exact route bytes the agent listed in its signed adapter.enable request;
 * - both tokens are already set up on the vault with the price check on and a spread of at most the default.
 * The review defaults to Careful caps and an end within 7 days, and is always Dangerous.
 */

export const AGENT_ADAPTER_MAX_TERM = 7n * 86_400n;
const CAREFUL_RUNS = Number(PERMIT_PRESETS.Careful.runs);
const CAREFUL_WINDOW = 6 * 3600;

/** Inputs the inbox already has: the signed adapter.enable requests and the indexer's codehash watch. */
export interface AgentAdapterContext {
  /** adapter.enable requests from the proposals feed. Each one is re-verified here; the feed is only a source. */
  requests: readonly ProposalRequestWire[];
  /** The indexer's adapters view, when it is available. */
  indexed?: readonly IndexedAdapter[];
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}

export interface AgentRouteView {
  bytes: Hex;
  hash: Hex;
  /** A plain reading of the route when its shape is recognized, such as "Supply via pool 0x8bAB…aE27". */
  label?: string;
}

export interface AgentAdapterGrantReview {
  report: AdapterCheckReport;
  risk: AdapterRiskInputs;
  routes: AgentRouteView[];
  /** Careful caps and the 7 day end, applied unless the owner tightens the limits themselves. */
  defaults: Required<Pick<GrantFields, "maxAmountPerTrade" | "totalBudget" | "expiry" | "maxExecutionsPerWindow" | "windowSeconds">>;
  /** Latest allowed end: the start of the UTC day 7 days from the checked block, so a re-check builds the same call. */
  expiryCap: bigint;
}

export interface AgentAdapterSetup {
  input: { symbol: string; decimals: number };
  output: { symbol: string; decimals: number };
  adapter: { name: string; address: string };
  agentAdapter: AgentAdapterGrantReview;
}

type Live = { blockNumber: bigint; timestamp: bigint };
type Client = Pick<PublicClient, "readContract" | "getCode" | "getStorageAt" | "call">;

/**
 * The newest signed adapter.enable request from this operator for this vault and adapter, verified in the browser.
 * The shared verifier makes adapter.enable operator-only: the signature must recover to the proposer, and the proposer
 * must be the operator, so a request that only names the operator in a field is no evidence.
 * Only the newest request counts, by nonce, so routes or a codehash the agent later replaced cannot be used. The
 * feed's superseded status is per operator and kind, so a later request for a different adapter does not erase this one.
 */
export async function agentAdapterEvidence(
  agent: AgentAdapterContext, chainId: number, vault: Address, operator: Address, adapter: Address,
) {
  let newest: Awaited<ReturnType<typeof verifyAdapterProposalRequest>> | undefined;
  for (const request of agent.requests) {
    try {
      const verified = await verifyAdapterProposalRequest(decodeFragment(encodeProposalRequestFragment(request)), chainId);
      const { payload, proposal } = verified;
      if (!same(proposal.vault, vault) || !same(proposal.operator, operator) || !same(proposal.proposer, operator) ||
          !same(payload.adapter, adapter)) continue;
      if (!newest || proposal.nonce > newest.proposal.nonce) newest = verified;
    } catch {
      // A request that fails verification is no evidence at all.
    }
  }
  if (!newest) return undefined;
  const vectors = new Map<Hex, Hex>();
  for (const vector of newest.payload.routeVectors ?? []) vectors.set(keccak256(vector), vector);
  return { vectors, codehash: newest.payload.codehash, nonce: newest.proposal.nonce };
}

const NAMED_ACTIONS = ["SUPPLY", "WITHDRAW", "DEPOSIT", "REDEEM", "BUY", "SELL", "SWAP"] as const;
const uint8Abi = [{ type: "function", name: "x", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const;

async function callUint(client: Client, adapter: Address, signature: string): Promise<bigint | undefined> {
  try {
    const result = await client.call({ to: adapter, data: toFunctionSelector(signature) });
    if (!result.data || size(result.data) !== 32) return undefined;
    return decodeAbiParameters(uint8Abi[0].outputs, result.data)[0];
  } catch {
    return undefined;
  }
}

/**
 * Reads a route as plain words when its shape is recognized:
 * - a Uniswap v3 packed path;
 * - abi.encode(uint8 action, address target), where the adapter's own read-only constants such as SUPPLY() name the
 *   action, and a pool() getter that returns the same address names the target.
 * Anything else stays hex with its hash. Calls are read-only eth_calls on the adapter.
 */
export async function describeAgentRoutes(
  client: Client, adapter: Address, code: Hex | undefined, routes: readonly Hex[], symbol: (token: Address) => string,
): Promise<AgentRouteView[]> {
  const selectors = code ? scanOpcodes(code).selectors : new Set<Hex>();
  const actions = new Map<bigint, string>();
  for (const name of NAMED_ACTIONS) {
    if (!selectors.has(toFunctionSelector(`${name}()`))) continue;
    const value = await callUint(client, adapter, `${name}()`);
    if (value !== undefined && value < 256n && !actions.has(value)) actions.set(value, name[0] + name.slice(1).toLowerCase());
  }
  let pool: Address | undefined;
  if (selectors.has(toFunctionSelector("pool()"))) {
    const value = await callUint(client, adapter, "pool()");
    if (value !== undefined && value < 1n << 160n) pool = getAddress(`0x${value.toString(16).padStart(40, "0")}`);
  }
  return routes.map((bytes) => {
    const hash = keccak256(bytes);
    try {
      const { tokens, fees } = decodeV3Path(bytes);
      const parts = tokens.flatMap((token, i) => (i < fees.length ? [symbol(token), `${fees[i]! / 10_000}%`] : [symbol(token)]));
      return { bytes, hash, label: `Uniswap v3 path ${parts.join(" to ")}` };
    } catch {
      // Not a v3 path.
    }
    if (size(bytes) === 64) {
      const [word, target] = decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], bytes);
      if (word < 256n && target < 1n << 160n) {
        const address = getAddress(`0x${target.toString(16).padStart(40, "0")}`);
        const action = actions.get(word) ?? `Action ${word}`;
        const via = pool && same(pool, address) ? `pool ${shortAddress(address)}` : shortAddress(address);
        return { bytes, hash, label: `${action} via ${via}` };
      }
    }
    return { bytes, hash };
  });
}

function minBig(a: bigint, b: bigint) {
  return a < b ? a : b;
}

/** Careful buy caps in the input token: 25 and 100 USD, at 1:1 for a dollar-priced token, else at the vault's feed price. */
function carefulCaps(decimals: number, unitUsd: number | undefined): [bigint, bigint] | undefined {
  const [trade, budget] = PERMIT_PRESETS.Careful.buy;
  if (unitUsd === undefined || !(unitUsd > 0)) return undefined;
  if (unitUsd >= 0.9 && unitUsd <= 1.1) return [parseUnits(trade, decimals), parseUnits(budget, decimals)];
  const units = (usd: string) => {
    const value = Number(usd) / unitUsd;
    const rounded = Number(value.toPrecision(2));
    return parseUnits(rounded.toFixed(Math.min(decimals, 18)), decimals);
  };
  return [units(trade), units(budget)];
}

/** The start of the UTC day 7 days after `timestamp`. It only moves at midnight, so a pre-sign re-check matches. */
export function agentExpiryCap(timestamp: bigint): bigint {
  const day = 86_400n;
  return ((timestamp + AGENT_ADAPTER_MAX_TERM) / day) * day;
}

/**
 * Checks every gate for a grant naming an unreviewed adapter. Returns undefined when the request has no signed
 * adapter.enable evidence, so the caller refuses it exactly as before with adapter-not-reviewed.
 */
export async function agentAdapterGrantSetup(
  grant: GrantFields,
  context: {
    client: Client;
    chainId: number;
    vault: Address;
    operator: Address;
    config: ChainConfig;
    agent: AgentAdapterContext;
    adapterEnabled: boolean;
    signal?: AbortSignal;
  },
  live: Live,
): Promise<Blocked | AgentAdapterSetup> {
  const { client, chainId, vault, operator, config, agent } = context;
  if (!unreviewedAllowed(chainId, config.testnet)) return blocked("adapter-not-reviewed");
  const evidence = await agentAdapterEvidence(agent, chainId, vault, operator, grant.adapter);
  if (!evidence) return blocked("adapter-not-reviewed");
  if (!context.adapterEnabled) return blocked("agent-adapter-disabled");
  const watched = agent.indexed?.find((item) => same(item.adapter, grant.adapter));
  if (watched?.status === "adapter-changed") return blocked("agent-adapter-changed");

  const code = await client.getCode({ address: grant.adapter, blockNumber: live.blockNumber });
  // The codehash recorded when the adapter was enabled, else the one in the agent's newest signed request.
  const expected = watched?.codehash ?? evidence.codehash;
  const report = await runAdapterChecks({
    client, chainId, adapter: grant.adapter, codehash: expected,
    blockNumber: live.blockNumber, fetchImpl: agent.fetchImpl, signal: context.signal,
  });
  if (report.checks.find((check) => check.id === "code")?.status !== "pass") return blocked("agent-adapter-changed");
  if (report.tier !== "checks-passed") return blocked("agent-adapter-checks");
  if (!grant.routeHashes.every((hash) => evidence.vectors.has(hash))) return blocked("route-not-reviewed");

  const settings = await Promise.all([grant.tokenIn, grant.tokenOut].map((token) =>
    client.readContract({ address: vault, abi: frogVaultAbi, functionName: "getToken", args: [token], blockNumber: live.blockNumber })));
  if (settings.some((s) => !s.allowed)) return blocked("token-not-reviewed");
  if (settings.some((s) => s.oracleCheckDisabled || same(s.feed, zeroAddress) || s.maxSpreadBps > DEFAULT_SPREAD_BPS || s.maxStaleness === 0)) {
    return blocked("oracle-policy");
  }

  const risk = await readAdapterRisk({ client: client as PublicClient, vault, signal: context.signal }, config,
    { adapter: grant.adapter, pairs: [{ tokenIn: grant.tokenIn, tokenOut: grant.tokenOut }] }, live);
  const [inPair] = risk.pairs;
  const symbolOf = (token: Address) =>
    same(token, grant.tokenIn) ? inPair!.inSymbol : same(token, grant.tokenOut) ? inPair!.outSymbol
      : config.tokens.find((t) => same(t.address, token))?.symbol ?? shortAddress(token);
  const decimalsOf = async (token: Address) => config.tokens.find((t) => same(t.address, token))?.decimals ??
    Number(await client.readContract({ address: token, abi: [{ type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] }], functionName: "decimals" }));
  const [inDecimals, outDecimals] = await Promise.all([decimalsOf(grant.tokenIn), decimalsOf(grant.tokenOut)]);
  const price = await readUsd(client as PublicClient, settings[0]!.feed, settings[0]!.maxStaleness, live.timestamp, undefined, inDecimals);

  const expiryCap = agentExpiryCap(live.timestamp);
  const caps = carefulCaps(inDecimals, price.unitUsd);
  // Without a fresh price there are no Careful caps to set, and the agent's own numbers are never a fallback.
  if (!caps) return blocked("agent-adapter-price");
  const maxAmountPerTrade = minBig(grant.maxAmountPerTrade, caps[0]);
  const budgetCap = minBig(grant.totalBudget, caps[1]);
  const defaults = {
    maxAmountPerTrade,
    totalBudget: budgetCap < maxAmountPerTrade ? maxAmountPerTrade : budgetCap,
    expiry: minBig(grant.expiry, expiryCap),
    maxExecutionsPerWindow: Math.min(grant.maxExecutionsPerWindow, CAREFUL_RUNS),
    windowSeconds: Math.max(grant.windowSeconds, CAREFUL_WINDOW),
  };
  const routes = await describeAgentRoutes(client, grant.adapter, code, grant.routeHashes.map((hash) => evidence.vectors.get(hash)!), symbolOf);
  return {
    input: { symbol: inPair!.inSymbol, decimals: inDecimals },
    output: { symbol: inPair!.outSymbol, decimals: outDecimals },
    adapter: { name: `Agent-built adapter ${shortAddress(grant.adapter)}`, address: grant.adapter },
    agentAdapter: { report, risk, routes, defaults, expiryCap },
  };
}

type Limits = AgentAdapterGrantReview["defaults"];
const LIMIT_KEYS = ["maxAmountPerTrade", "totalBudget", "expiry", "maxExecutionsPerWindow", "windowSeconds"] as const;

/** The five limits of a reviewed grant, exactly as built. The pre-sign re-check passes these so the signed grant matches. */
export function reviewedLimits(grant: GrantFields): Limits {
  return {
    maxAmountPerTrade: grant.maxAmountPerTrade, totalBudget: grant.totalBudget, expiry: grant.expiry,
    maxExecutionsPerWindow: grant.maxExecutionsPerWindow, windowSeconds: grant.windowSeconds,
  };
}

/** The Careful defaults that differ from the agent's request, for display: only those tiles read "Tightened". */
export function changedDefaults(defaults: Limits, requested: GrantFields): Partial<Limits> | undefined {
  const changed = Object.fromEntries(
    LIMIT_KEYS.filter((key) => defaults[key] !== requested[key]).map((key) => [key, defaults[key]]),
  ) as Partial<Limits>;
  return Object.keys(changed).length ? changed : undefined;
}
