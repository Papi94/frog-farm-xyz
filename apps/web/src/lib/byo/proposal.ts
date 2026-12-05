import { protectionReviewAllowsSigning, reviewTokenProtection, type TokenProtectionReview } from "../vaultSafety";
import { zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import { chainConfigs } from "@/config/chains";
import { GRANT_PAGE_SIZE, verifyVaultOrigin } from "../chainReads";
import { same } from "../reports/envelopes";
import { reportClient } from "../reports/indexer";
import { verifyAuthorization } from "../reports/verify";
import { encodeGrant, encodeMulticall, encodeRevoke, encodeSetAdapter, encodeSetTokens } from "../vaultCalls";
import { agentAdapterGrantSetup, type AgentAdapterContext, type AgentAdapterGrantReview } from "./agentAdapterGrant";
import { ByoError, decodeFragment, type GrantFields, type ProposalPayload } from "./bundle";
import { blocked, classifyGrant, grantSetup, pinnedDeployment, type Blocked, type Risk } from "./risk";
import { readGrantState, readProposalState, stateHash, type ProposalState } from "./stateHash";
import { checkLinkTime, verifyPairingBundle, verifyProposalRequest, type VerifiedProposal } from "./verify";

export type ReviewContext = {
  client: PublicClient;
  chainId: number;
  vault: Address;
  account: Address;
  /** Unix seconds. UI callers normally use the current clock. */
  now?: bigint;
  signal?: AbortSignal;
  protectionAcknowledgment?: string;
  /**
   * Signed adapter.enable requests and the indexer's codehash watch. Without it, a grant naming an adapter outside the
   * manifest is refused as adapter-not-reviewed, as before.
   */
  agentAdapters?: AgentAdapterContext;
};

export type GrantTightening = Partial<Pick<GrantFields,
  "maxAmountPerTrade" | "totalBudget" | "expiry" | "maxExecutionsPerWindow" | "windowSeconds">>;

type Transaction = { chainId: number; account: Address; to: Address; data: Hex; value: 0n };
type Ready = {
  risk: Risk;
  /**
   * What bounds the price on-chain. "unbounded" (a price-check-off token through a plain adapter, testnets only;
   * mainnets block it) always reviews as Dangerous: show UNBOUNDED_PRICE_TESTNET_TEXT plainly.
   */
  priceBound?: "vault-floor" | "guard-twap" | "unbounded";
  transaction: Transaction;
  protectionReview?: TokenProtectionReview;
  /** Limits used to build transaction.data, including any owner tightening. */
  grant?: GrantFields;
  assets?: {
    input: { symbol: string; decimals: number };
    output: { symbol: string; decimals: number };
    adapter: { name: string; address: string };
  };
  /** Set for a grant naming an agent-built adapter: its live checks, risk inputs, exact routes and default limits. */
  agentAdapter?: AgentAdapterGrantReview;
};

type Review = Blocked | Ready;
type PairingReview = Blocked | (
  { pairing: Awaited<ReturnType<typeof verifyPairingBundle>> } & (
    Ready | { risk: "Check carefully"; transaction?: never }
  )
);
type ProposalReview = Blocked | (Ready & { verified: VerifiedProposal; stateChanged: boolean; blockNumber: bigint });
type SignedIdentity = { vault: Address; operator: Address; issuedAt: bigint; expiresAt: bigint };

function clock(context: ReviewContext): bigint {
  return context.now ?? BigInt(Math.floor(Date.now() / 1000));
}

export async function loadReviewContext(message: SignedIdentity, context: ReviewContext) {
  context.signal?.throwIfAborted();
  checkLinkTime(message, clock(context));
  if (!same(context.vault, message.vault)) return blocked("vault-mismatch");
  if (same(message.operator, message.vault)) return blocked("operator-is-vault");
  const deployment = pinnedDeployment(context.chainId);
  const config = chainConfigs.find((item) => item.id === context.chainId);
  if (!deployment || !config?.factory || !same(deployment.factory.address, config.factory)) return blocked("unsupported-deployment");
  if (deployment.houseOperators.some((operator) => same(operator, message.operator))) return blocked("operator-is-house");

  const { client, vault, account } = context;
  if (await client.getChainId() !== context.chainId) return blocked("chain-mismatch");
  const origin = await verifyVaultOrigin(client, config, vault);
  if (origin.status !== "verified") return blocked("unverified-vault");

  const block = await client.getBlock();
  const blockNumber = block.number;
  const owner = await client.readContract({ abi: frogVaultAbi, address: vault, functionName: "owner", blockNumber });
  if (!same(owner, account) || same(owner, zeroAddress)) return blocked("owner-mismatch");
  if (same(message.operator, owner)) return blocked("operator-is-owner");
  const code = await client.getCode({ address: message.operator, blockNumber });
  if (code && code !== "0x") return blocked("operator-has-code");
  return { config, deployment, blockNumber, timestamp: block.timestamp };
}

export function tighten(grant: GrantFields, limits?: GrantTightening): GrantFields | undefined {
  const maxAmountPerTrade = limits?.maxAmountPerTrade ?? grant.maxAmountPerTrade;
  const totalBudget = limits?.totalBudget ?? grant.totalBudget;
  const expiry = limits?.expiry ?? grant.expiry;
  const maxExecutionsPerWindow = limits?.maxExecutionsPerWindow ?? grant.maxExecutionsPerWindow;
  const windowSeconds = limits?.windowSeconds ?? grant.windowSeconds;
  if (typeof maxAmountPerTrade !== "bigint" || typeof totalBudget !== "bigint" || typeof expiry !== "bigint" ||
      maxAmountPerTrade < 1n || maxAmountPerTrade > grant.maxAmountPerTrade ||
      totalBudget < maxAmountPerTrade || totalBudget > grant.totalBudget || expiry > grant.expiry ||
      !Number.isInteger(maxExecutionsPerWindow) || maxExecutionsPerWindow < 1 ||
      maxExecutionsPerWindow > grant.maxExecutionsPerWindow || !Number.isInteger(windowSeconds) ||
      windowSeconds < grant.windowSeconds || windowSeconds > 0xffffffff) return undefined;
  return { ...grant, maxAmountPerTrade, totalBudget, expiry, maxExecutionsPerWindow, windowSeconds };
}

async function simulated(context: ReviewContext, ready: Omit<Ready, "transaction">, data: Hex): Promise<Review> {
  const { chainId, account, vault: to } = context;
  const transaction = { chainId, account, to, data, value: 0n } as const;
  try {
    context.signal?.throwIfAborted();
    await context.client.call({ account, to, data, value: 0n });
    context.signal?.throwIfAborted();
    return { ...ready, transaction };
  } catch {
    return blocked("simulation-failed");
  }
}

export type LiveContext = Exclude<Awaited<ReturnType<typeof loadReviewContext>>, Blocked>;

async function grantReview(
  payload: Exclude<ProposalPayload, { kind: "permit.revoke" }>,
  context: ReviewContext, live: LiveContext, state: ProposalState, operator: Address,
  replaceGrantIds: readonly bigint[], limits?: GrantTightening,
): Promise<Review> {
  // Any adapter the signed manifest lists, at any tier, keeps the existing path and its existing refusals.
  const pinned = live.deployment.adapters.some((item) => same(item.address, payload.grant.adapter));
  if (!pinned && context.agentAdapters) {
    return agentGrantReview(payload, context, context.agentAdapters, live, state, operator, replaceGrantIds, limits);
  }
  const grant = tighten(payload.grant, limits);
  if (!grant) return blocked("invalid-tightening");
  if (grant.expiry <= live.timestamp) return blocked("grant-expired");
  const setup = grantSetup(grant, state, live.config, live.deployment, payload.kind === "permit.grant");
  if ("risk" in setup) return setup;
  const { input, output, adapter } = setup;
  const routeChecks = await Promise.all(state.grants.flatMap(({ grantId }) => grant.routeHashes.map((hash) =>
    context.client.readContract({ abi: frogVaultAbi, address: context.vault, functionName: "isRouteAllowed",
      args: [grantId, hash], blockNumber: live.blockNumber }),
  )));
  const risk = setup.priceBound === "unbounded" ? "Dangerous"
    : classifyGrant(grant, state.grants, live.timestamp, input, routeChecks.every(Boolean));
  const calls: Hex[] = [];
  if (replaceGrantIds.length) calls.push(encodeRevoke(replaceGrantIds));
  if (setup.tokens.length) calls.push(encodeSetTokens(setup.tokens));
  if (setup.enableAdapter) calls.push(encodeSetAdapter(adapter.address as Address, true));
  calls.push(encodeGrant([{ ...grant, operator }]));
  const data = encodeMulticall(calls);
  const protectionReview = setup.tokens.length ? await reviewTokenProtection(context.client, context.vault, data) : undefined;
  if (protectionReview && protectionReview.code !== "no-impact" &&
      !protectionReviewAllowsSigning(protectionReview, context.protectionAcknowledgment)) {
    return { ...blocked(protectionReview.code), protectionReview };
  }
  return simulated(context, { risk, priceBound: setup.priceBound, grant, protectionReview, assets: { input, output, adapter } }, data);
}

/**
 * A grant naming an agent-built adapter. Every gate is in agentAdapterGrantSetup. Careful caps and the 7 day end apply
 * unless the owner tightens; the end is always clamped to 7 days. No token or adapter setup is ever added.
 */
async function agentGrantReview(
  payload: Exclude<ProposalPayload, { kind: "permit.revoke" }>,
  context: ReviewContext, agent: AgentAdapterContext, live: LiveContext, state: ProposalState, operator: Address,
  replaceGrantIds: readonly bigint[], limits?: GrantTightening,
): Promise<Review> {
  const setup = await agentAdapterGrantSetup(payload.grant, {
    client: context.client, chainId: context.chainId, vault: context.vault, operator, config: live.config, agent,
    adapterEnabled: state.adapters.find((item) => same(item.adapter, payload.grant.adapter))?.enabled ?? false,
    signal: context.signal,
  }, live);
  if ("risk" in setup) return setup;
  const { defaults, expiryCap } = setup.agentAdapter;
  // The owner's own numbers win field by field; every field they leave out keeps its Careful default, never the
  // agent's request. The end is always clamped to the 7 day cap.
  const chosen = Object.fromEntries(Object.entries(limits ?? {}).filter(([, value]) => value !== undefined)) as GrantTightening;
  const merged: GrantTightening = { ...defaults, ...chosen };
  const requestedEnd = merged.expiry ?? defaults.expiry;
  const applied: GrantTightening = { ...merged, expiry: requestedEnd < expiryCap ? requestedEnd : expiryCap };
  const grant = tighten(payload.grant, applied);
  if (!grant) return blocked("invalid-tightening");
  if (grant.expiry <= live.timestamp) return blocked("grant-expired");
  const calls: Hex[] = [];
  if (replaceGrantIds.length) calls.push(encodeRevoke(replaceGrantIds));
  calls.push(encodeGrant([{ ...grant, operator }]));
  return simulated(context, {
    risk: "Dangerous", priceBound: "vault-floor", grant,
    assets: { input: setup.input, output: setup.output, adapter: setup.adapter }, agentAdapter: setup.agentAdapter,
  }, encodeMulticall(calls));
}

// getGrant is the source of the active IDs. Recent activity or a paged UI list can miss an older grant.
export async function activeGrantIds(
  context: Pick<ReviewContext, "client" | "vault" | "signal">, live: Pick<LiveContext, "blockNumber" | "timestamp">,
) {
  const { client, vault } = context;
  const { blockNumber, timestamp } = live;
  const next = await client.readContract({ abi: frogVaultAbi, address: vault, functionName: "nextGrantId", blockNumber });
  const active: bigint[] = [];
  for (let id = 1n; id < next;) {
    context.signal?.throwIfAborted();
    const page: bigint[] = [];
    for (; page.length < GRANT_PAGE_SIZE && id < next; id++) page.push(id);
    const grants = await Promise.all(page.map((grantId) => readGrantState(client, vault, blockNumber, grantId)));
    for (const grant of grants) {
      if (grant.operator !== zeroAddress && !grant.revoked && !grant.invalidated && grant.expiry >= timestamp) active.push(grant.grantId);
    }
  }
  return active;
}

function sameIds(expected: readonly bigint[], actual: readonly bigint[]) {
  return expected.length === actual.length && new Set(actual).size === actual.length && actual.every((id) => expected.includes(id));
}

function reviewError(error: unknown): Blocked {
  return blocked(error instanceof ByoError ? error.code : "state-unavailable");
}

/**
 * Review a pairing from location.hash. A pairing with no embedded grant has no owner transaction.
 * The UI should match pairing.fingerprint.display before showing Sign and render finePrint as text.
 */
export async function reviewPairingFragment(
  fragment: string, context: ReviewContext, edits?: { tighten?: GrantTightening; replaceGrantIds?: readonly bigint[] },
): Promise<PairingReview> {
  try {
    const pairing = await verifyPairingBundle(decodeFragment(fragment), context.chainId);
    const live = await loadReviewContext(pairing.pairing, context);
    if ("risk" in live) return live;
    const payload = pairing.initial?.payload;
    if (!payload) return { risk: "Check carefully", pairing };
    if (payload.kind !== "permit.grant") return blocked("payload-invalid");
    const active = await activeGrantIds(context, live);
    if (!sameIds(active, edits?.replaceGrantIds ?? [])) return { ...blocked("replace-required"), activeGrantIds: active };
    const state = await readProposalState(context.client, context.vault, payload, live.blockNumber);
    const review = await grantReview(payload, context, live, state, pairing.pairing.operator, active, edits?.tighten);
    if (review.risk === "Blocked") return review;
    checkLinkTime(pairing.pairing, clock(context));
    return { ...review, pairing };
  } catch (error) {
    return reviewError(error);
  }
}

export async function reporterStillAuthorized(
  verified: Pick<VerifiedProposal, "authorization" | "authorizationDigest"> & { proposal: { vault: Address; operator: Address; proposer: Address } }, context: ReviewContext, live: LiveContext, state: ProposalState,
) {
  const auth = verified.authorization;
  if (!auth) return true;
  const { authorization } = auth;
  const grantId = BigInt(authorization.grantId);
  const grant = state.grants.find((grant) => grant.grantId === grantId) ??
    await readGrantState(context.client, context.vault, live.blockNumber, grantId);
  if (!same(grant.operator, verified.proposal.operator) || grant.revoked || grant.invalidated || grant.expiry < live.timestamp ||
      BigInt(authorization.expiresAt) < live.timestamp || !live.deployment.readApiUrl) return false;

  const { vault, operator, proposer } = verified.proposal;
  const api = reportClient(new URL(live.deployment.readApiUrl), vault, grantId);
  const current = await api.authorization(context.signal ?? new AbortController().signal);
  if (!("authorization" in current)) return false;
  const latest = current.authorization.authorization;
  const proof = await verifyAuthorization(current.authorization, operator);
  return !proof.code && current.authorization.chainId === context.chainId && latest.grantId === authorization.grantId &&
    same(latest.vault, vault) && same(latest.operator, operator) && same(latest.reporter, proposer) &&
    BigInt(latest.expiresAt) >= live.timestamp && BigInt(latest.nonce) >= BigInt(authorization.nonce) &&
    (latest.nonce !== authorization.nonce || proof.proof?.digest === verified.authorizationDigest);
}

/** Review an inbox request from location.hash. Re-run before handing the reviewed transaction to the wallet. */
export async function reviewProposalFragment(
  fragment: string, context: ReviewContext, limits?: GrantTightening,
): Promise<ProposalReview> {
  try {
    const verified = await verifyProposalRequest(decodeFragment(fragment), context.chainId);
    const { proposal, payload } = verified;
    const live = await loadReviewContext(proposal, context);
    if ("risk" in live) return live;
    if (proposal.basedOnBlock > live.blockNumber) return blocked("state-unavailable");
    const state = await readProposalState(context.client, context.vault, payload, live.blockNumber);
    if (!await reporterStillAuthorized(verified, context, live, state)) return blocked("reporter-not-authorized");
    if (state.grants.some((grant) => !same(grant.operator, proposal.operator))) return blocked("grant-operator-mismatch");
    const stateChanged = stateHash(state) !== proposal.stateHash;

    let review: Review;
    if (payload.kind === "permit.revoke") {
      review = await simulated(context, { risk: "Routine" }, encodeRevoke(payload.grantIds));
    } else {
      const replace = payload.kind === "permit.change" ? payload.replaceGrantIds : [];
      review = await grantReview(payload, context, live, state, proposal.operator, replace, limits);
    }
    if (review.risk === "Blocked") return review;
    checkLinkTime(proposal, clock(context));
    return { ...review, verified, stateChanged, blockNumber: live.blockNumber };
  } catch (error) {
    return reviewError(error);
  }
}
