import { isAddress, keccak256, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { erc20Abi, frogVaultAbi } from "@/abi";
import { chainConfigs, type ChainConfig } from "@/config/chains";
import { runAdapterChecks, unreviewedAllowed, type AdapterCheckReport } from "../adapterChecks";
import { same } from "../reports/envelopes";
import { decodePayloadBytes, MAX_PAYLOAD_BYTES } from "../reports/payload";
import { encodeSetAdapter } from "../vaultCalls";
import { ByoError, decodeProposalRequest, hasMembers, parseObject } from "./bundle";
import { activeGrantIds, loadReviewContext, reporterStillAuthorized, type ReviewContext } from "./proposal";
import { blocked, pinnedDeployment, type BlockCode, type Blocked } from "./risk";
import { readGrantState, stateHash, type ProposalState } from "./stateHash";
import { checkLinkTime, verifyProposalEnvelope } from "./verify";

/** Proposal kind for an agent-built adapter (schemas/byo/proposal.adapter.enable.v1.schema.json). */
export const ADAPTER_ENABLE_KIND = "adapter.enable";
export type AdapterEnableKind = typeof ADAPTER_ENABLE_KIND;
export type AdapterRouteEncoding = "uniswap-v3-path" | "custom";

export interface AdapterEnablePayload {
  kind: AdapterEnableKind;
  chainId: number;
  vault: Address;
  adapter: Address;
  codehash: Hex;
  sourceUrl: string;
  routeEncoding: AdapterRouteEncoding;
  routeVectors?: Hex[];
  pairs: { tokenIn: Address; tokenOut: Address }[];
  purpose: string;
}

export function isAdapterEnableKind(kind: string): kind is AdapterEnableKind {
  return kind === ADAPTER_ENABLE_KIND;
}

const addressPattern = /^0x[0-9a-fA-F]{40}$/;
const codehashPattern = /^0x[0-9a-f]{64}$/;
/** Zero, and keccak256 of empty code: neither can be a deployed adapter. */
const impossibleCodehashes = new Set(["0x" + "0".repeat(64), "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"]);
const vectorPattern = /^0x(?:[0-9a-f]{2}){1,512}$/;
const required = ["schemaVersion", "kind", "chainId", "vault", "adapter", "codehash", "sourceUrl", "routeEncoding", "pairs", "purpose"];

function address(value: unknown): Address {
  if (typeof value !== "string" || !addressPattern.test(value) || !isAddress(value, { strict: false })) {
    throw new ByoError("payload-invalid");
  }
  return value.toLowerCase() as Address;
}

/** The schema's https pattern. No user info, so the link cannot hide its real host. */
const sourceUrlPattern = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~!$&'()*+,;=:@%/?#-]*)?$/;

function httpsUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 512 || !sourceUrlPattern.test(value)) throw new ByoError("payload-invalid");
  return value;
}

function purposeText(value: unknown): string {
  if (typeof value !== "string") throw new ByoError("payload-invalid");
  const length = [...value].length;
  if (length < 1 || length > 140 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]/u.test(value)) {
    throw new ByoError("payload-invalid");
  }
  return value;
}

/** Parses the exact adapter.enable payload bytes. Every rule here is also in the backend schema. */
export function parseAdapterEnablePayload(bytes: Uint8Array, chainId: number): AdapterEnablePayload {
  if (bytes.length > MAX_PAYLOAD_BYTES) throw new ByoError("payload-too-large");
  const value = parseObject(bytes, "payload-invalid");
  if (!hasMembers(value, required, ["routeVectors"]) || value.schemaVersion !== "1" || value.kind !== ADAPTER_ENABLE_KIND) {
    throw new ByoError("payload-invalid");
  }
  if (typeof value.chainId !== "number" || !Number.isInteger(value.chainId) || value.chainId < 1 || value.chainId > 0xffffffff ||
      value.chainId !== chainId) {
    throw new ByoError("payload-invalid");
  }
  const vault = address(value.vault);
  const adapter = address(value.adapter);
  if (typeof value.codehash !== "string" || !codehashPattern.test(value.codehash) || impossibleCodehashes.has(value.codehash)) {
    throw new ByoError("payload-invalid");
  }
  const sourceUrl = httpsUrl(value.sourceUrl);
  const routeEncoding = value.routeEncoding;
  if (routeEncoding !== "uniswap-v3-path" && routeEncoding !== "custom") throw new ByoError("payload-invalid");
  let routeVectors: Hex[] | undefined;
  if (Object.hasOwn(value, "routeVectors")) {
    const vectors = value.routeVectors;
    if (!Array.isArray(vectors) || vectors.length < 1 || vectors.length > 8 || new Set(vectors).size !== vectors.length ||
        !vectors.every((v) => typeof v === "string" && vectorPattern.test(v))) throw new ByoError("payload-invalid");
    routeVectors = vectors as Hex[];
  }
  if (routeEncoding === "custom" && !routeVectors) throw new ByoError("payload-invalid");
  if (!Array.isArray(value.pairs) || value.pairs.length < 1 || value.pairs.length > 4) throw new ByoError("payload-invalid");
  const seen = new Set<string>();
  const pairs = value.pairs.map((pair: unknown) => {
    if (!pair || typeof pair !== "object" || Array.isArray(pair) ||
        !hasMembers(pair as Record<string, unknown>, ["tokenIn", "tokenOut"], [])) throw new ByoError("payload-invalid");
    const { tokenIn: rawIn, tokenOut: rawOut } = pair as Record<string, unknown>;
    const tokenIn = address(rawIn);
    const tokenOut = address(rawOut);
    const key = `${tokenIn}:${tokenOut}`;
    if (tokenIn === tokenOut || seen.has(key) || tokenIn === zeroAddress || tokenOut === zeroAddress) {
      throw new ByoError("payload-invalid");
    }
    seen.add(key);
    return { tokenIn, tokenOut };
  });
  // Matches the backend: the adapter is not the vault or a pair token, and no pair trades the vault itself.
  if (adapter === zeroAddress || adapter === vault || pairs.some((p) => p.tokenIn === adapter || p.tokenOut === adapter ||
      p.tokenIn === vault || p.tokenOut === vault)) {
    throw new ByoError("payload-invalid");
  }
  return {
    kind: ADAPTER_ENABLE_KIND, chainId: value.chainId, vault, adapter, codehash: value.codehash as Hex, sourceUrl,
    routeEncoding, routeVectors, pairs, purpose: purposeText(value.purpose),
  };
}

/** Whether a decoded request link carries an adapter.enable proposal. Signature checks still follow. */
export function isAdapterProposalBytes(bytes: Uint8Array): boolean {
  try {
    return decodeProposalRequest(bytes).proposal.kind === ADAPTER_ENABLE_KIND;
  } catch {
    return false;
  }
}

/** Verifies the signed envelope and payload of an adapter.enable request for this chain. */
export async function verifyAdapterProposalRequest(bytes: Uint8Array, chainId: number) {
  const verified = await verifyProposalEnvelope(
    bytes,
    chainId,
    isAdapterEnableKind,
    (encoded: string, hash: Hex) => {
      const payloadBytes = encoded === "" ? new Uint8Array() : decodePayloadBytes(encoded);
      if (typeof payloadBytes === "string") throw new ByoError(payloadBytes);
      if (keccak256(payloadBytes) !== hash) throw new ByoError("payload-hash-mismatch");
      return { payload: parseAdapterEnablePayload(payloadBytes, chainId), payloadBytes };
    },
    () => [],
    // adapter.enable is operator-only: a reporter can never ask for a new adapter.
    ({ operator, proposer }) => {
      if (!same(operator, proposer)) throw new ByoError("reporter-not-authorized");
    },
  );
  if (!same(verified.payload.vault, verified.proposal.vault)) throw new ByoError("payload-invalid");
  return verified;
}

export type VerifiedAdapterProposal = Awaited<ReturnType<typeof verifyAdapterProposalRequest>>;

// ---------------------------------------------------------------------------------------------------------------------
// Review
// ---------------------------------------------------------------------------------------------------------------------

export interface AdapterPairRisk {
  tokenIn: Address;
  tokenOut: Address;
  inSymbol: string;
  outSymbol: string;
  /** Sum of both tokens' maxSpreadBps when both are set up with their price check on. */
  spreadBps?: number;
  priceCheck: "on" | "off" | "not-set-up";
}

export interface AdapterBudget {
  token: Address;
  symbol: string;
  decimals: number;
  /** Budget left across active grants that name this adapter: totalBudget minus spent. */
  remaining: bigint;
}

export interface AdapterRiskInputs {
  pairs: AdapterPairRisk[];
  budgets: AdapterBudget[];
  grantCount: number;
}

type Transaction = { chainId: number; account: Address; to: Address; data: Hex; value: 0n };

export interface AdapterReviewReady {
  status: "review";
  verified: VerifiedAdapterProposal;
  report: AdapterCheckReport;
  alreadyEnabled: boolean;
  stateChanged: boolean;
  blockNumber: bigint;
  risk: AdapterRiskInputs;
  /** True when the adapter is not reviewed and this chain is a mainnet. No sign button is offered. */
  mainnetSuppressed: boolean;
  /** Present only when the owner can sign: owner connected, tier allows it, not enabled yet, and the simulation passed. */
  transaction?: Transaction;
}

export type AdapterReviewBlocked = Blocked & { status: "blocked"; verified?: VerifiedAdapterProposal };
export type AdapterReviewResult = AdapterReviewReady | AdapterReviewBlocked;

function stop(code: BlockCode, verified?: VerifiedAdapterProposal, from?: Blocked): AdapterReviewBlocked {
  return { ...(from ?? blocked(code)), status: "blocked", verified };
}

export type AdapterReviewContext = Omit<ReviewContext, "account"> & {
  /** The connected owner wallet. Without it the checks still run and the card shows no sign button. */
  account?: Address;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
};

async function tokenMeta(client: Pick<PublicClient, "readContract">, config: ChainConfig, token: Address) {
  const known = config.tokens.find((t) => same(t.address, token));
  if (known) return { symbol: known.symbol, decimals: known.decimals };
  const [symbol, decimals] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => undefined),
    client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }).catch(() => undefined),
  ]);
  const plain = typeof symbol === "string" && /^[A-Za-z0-9.]{1,16}$/.test(symbol) ? symbol : undefined;
  return { symbol: plain ?? `${token.slice(0, 6)}…${token.slice(-4)}`, decimals: typeof decimals === "number" ? decimals : 18 };
}

/** Reads the vault's own token settings and the grants that name this adapter, at one block. */
export async function readAdapterRisk(
  context: Pick<ReviewContext, "client" | "vault" | "signal">,
  config: ChainConfig,
  payload: Pick<AdapterEnablePayload, "adapter" | "pairs">,
  live: { blockNumber: bigint; timestamp: bigint },
): Promise<AdapterRiskInputs> {
  const { client, vault } = context;
  const { blockNumber } = live;
  const tokens = [...new Set(payload.pairs.flatMap((p) => [p.tokenIn, p.tokenOut]))];
  const settings = new Map(await Promise.all(tokens.map(async (token) => [
    token,
    {
      config: await client.readContract({ address: vault, abi: frogVaultAbi, functionName: "getToken", args: [token], blockNumber }),
      meta: await tokenMeta(client, config, token),
    },
  ] as const)));
  const pairs = payload.pairs.map(({ tokenIn, tokenOut }): AdapterPairRisk => {
    const a = settings.get(tokenIn)!;
    const b = settings.get(tokenOut)!;
    const priceCheck = !a.config.allowed || !b.config.allowed ? "not-set-up"
      : a.config.oracleCheckDisabled || b.config.oracleCheckDisabled ? "off" : "on";
    return {
      tokenIn, tokenOut, inSymbol: a.meta.symbol, outSymbol: b.meta.symbol, priceCheck,
      spreadBps: priceCheck === "on" ? a.config.maxSpreadBps + b.config.maxSpreadBps : undefined,
    };
  });

  const ids = await activeGrantIds(context, live);
  const grants = (await Promise.all(ids.map((id) => readGrantState(client, vault, blockNumber, id))))
    .filter((grant) => same(grant.adapter, payload.adapter));
  const byToken = new Map<string, AdapterBudget>();
  for (const grant of grants) {
    const left = grant.totalBudget > grant.spent ? grant.totalBudget - grant.spent : 0n;
    const key = grant.tokenIn.toLowerCase();
    const existing = byToken.get(key);
    if (existing) {
      existing.remaining += left;
    } else {
      const meta = settings.get(grant.tokenIn.toLowerCase() as Address)?.meta ?? await tokenMeta(client, config, grant.tokenIn);
      byToken.set(key, { token: grant.tokenIn, symbol: meta.symbol, decimals: meta.decimals, remaining: left });
    }
  }
  return { pairs, budgets: [...byToken.values()], grantCount: grants.length };
}

function reviewError(error: unknown, verified?: VerifiedAdapterProposal): AdapterReviewResult {
  if (error instanceof DOMException && error.name === "AbortError") throw error;
  return stop(error instanceof ByoError ? error.code : "state-unavailable", verified);
}

/**
 * Reviews an adapter.enable request: signature, vault and owner, then checks a to f in the browser, the risk inputs from
 * the vault's own settings, and a simulation of setAdapter(adapter, true) from the owner. Re-run it before signing.
 */
export async function reviewAdapterProposal(bytes: Uint8Array, context: AdapterReviewContext): Promise<AdapterReviewResult> {
  let verified: VerifiedAdapterProposal | undefined;
  try {
    verified = await verifyAdapterProposalRequest(bytes, context.chainId);
    const { proposal, payload } = verified;
    const now = context.now ?? BigInt(Math.floor(Date.now() / 1000));
    checkLinkTime(proposal, now);
    if (!same(context.vault, proposal.vault)) return stop("vault-mismatch", verified);
    const config = chainConfigs.find((item) => item.id === context.chainId);
    if (!config || !pinnedDeployment(context.chainId)) return stop("unsupported-deployment", verified);

    const { client, vault, account } = context;
    let blockNumber: bigint;
    let timestamp: bigint;
    let owner: Awaited<ReturnType<typeof loadReviewContext>> | undefined;
    if (account) {
      owner = await loadReviewContext(proposal, { ...context, account });
      if ("risk" in owner) return stop(owner.code, verified, owner);
      ({ blockNumber, timestamp } = owner);
    } else {
      if (await client.getChainId() !== context.chainId) return stop("chain-mismatch", verified);
      const block = await client.getBlock();
      blockNumber = block.number;
      timestamp = block.timestamp;
    }
    if (proposal.basedOnBlock > blockNumber) return stop("state-unavailable", verified);

    const enabled = await client.readContract({
      address: vault, abi: frogVaultAbi, functionName: "isAdapterEnabled", args: [payload.adapter], blockNumber,
    });
    const state: ProposalState = { grants: [], tokens: [], adapters: [{ adapter: payload.adapter, enabled }] };
    if (owner && !("risk" in owner) && account &&
        !await reporterStillAuthorized(verified, { ...context, account }, owner, state)) {
      return stop("reporter-not-authorized", verified);
    }
    const stateChanged = stateHash(state) !== proposal.stateHash;

    const [report, risk] = await Promise.all([
      runAdapterChecks({
        client, chainId: context.chainId, adapter: payload.adapter, codehash: payload.codehash, blockNumber,
        fetchImpl: context.fetchImpl, signal: context.signal,
      }),
      readAdapterRisk(context, config, payload, { blockNumber, timestamp }),
    ]);
    context.signal?.throwIfAborted();

    const mainnetSuppressed = report.tier !== "reviewed" && !unreviewedAllowed(context.chainId, config.testnet);
    const signable = report.tier === "reviewed" || (report.tier === "checks-passed" && !mainnetSuppressed);
    let transaction: Transaction | undefined;
    if (account && signable && !enabled) {
      const data = encodeSetAdapter(payload.adapter, true);
      try {
        await client.call({ account, to: vault, data, value: 0n });
      } catch {
        return stop("simulation-failed", verified);
      }
      context.signal?.throwIfAborted();
      transaction = { chainId: context.chainId, account, to: vault, data, value: 0n };
    }
    checkLinkTime(proposal, context.now ?? BigInt(Math.floor(Date.now() / 1000)));
    return {
      status: "review", verified, report, alreadyEnabled: enabled, stateChanged, blockNumber, risk, mainnetSuppressed, transaction,
    };
  } catch (error) {
    return reviewError(error, verified);
  }
}
