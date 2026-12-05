import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, getAddress, keccak256, toHex, zeroAddress, zeroHash, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { frogVaultAbi } from "@/abi";
import manifest from "../../../public/agents/v1/manifest.json";
import { encodeTokenPair, routeHash } from "../route";
import { typedMessage } from "../reports/verify";
import type { AuthorizationRequest } from "../reports/envelopes";
import { decodeFragment } from "./bundle";
import { reviewPairingFragment, reviewProposalFragment, type ReviewContext } from "./proposal";
import { stateHash, type GrantState } from "./stateHash";
import { byoTypedData, verifyPairingBundle, verifyProposalRequest } from "./verify";

vi.mock("../chainReads", async (importOriginal) => ({
  ...await importOriginal<typeof import("../chainReads")>(),
  verifyVaultOrigin: vi.fn().mockResolvedValue({ status: "verified" }),
}));

const pinned = manifest.chains["296"];
const stable = pinned.tokens.tUSDC;
const asset = pinned.tokens.tWBTC;
const adapter = pinned.adapters[0].address as Address;
const feeRoute = routeHash(encodeTokenPair(stable.address, asset.address));
const vault: Address = "0xc27ee903d5dba3bb844a3aa15f303231ed9a1272";
const operator = privateKeyToAccount(keccak256(toHex("BYO public test operator")));
const reporter = privateKeyToAccount(keccak256(toHex("BYO public test reporter")));
const account = "0x1111111111111111111111111111111111111111";
const chainId = 296;
const now = 1_796_400_000n;
const expiry = now + 86_400n;
const blockNumber = 43_920_628n;
const tokenFields = { adapter, tokenIn: stable.address as Address, tokenOut: asset.address as Address };
const wireGrant = {
  ...tokenFields, maxAmountPerTrade: "8000000", totalBudget: "20000000", expiry: expiry.toString(),
  maxExecutionsPerWindow: 2, windowSeconds: 21_600, routeHashes: [feeRoute],
};
const oldGrant: GrantState = {
  ...tokenFields, operator: operator.address, grantId: 7n,
  maxAmountPerTrade: 10_000_000n, totalBudget: 30_000_000n, spent: 10_000_000n,
  expiry, revoked: false, maxExecutionsPerWindow: 2, windowSeconds: 21_600,
  windowStart: now - 300n, executionsInWindow: 1,
};
const tokenState = ({ address, feed, maxSpreadBps, maxStaleness }: typeof stable) => ({
  token: address as Address, allowed: true, oracleCheckDisabled: false, feed: feed as Address, maxSpreadBps, maxStaleness,
});
const tokens = [tokenState(stable), tokenState(asset)];
const adapters = [{ adapter, enabled: true }];
const jsonBase64 = (raw: unknown) => Buffer.from(JSON.stringify(raw)).toString("base64");
const fragment = (raw: unknown) => "#" + Buffer.from(JSON.stringify(raw)).toString("base64url");

function rpc(options: {
  owner?: Address; code?: Hex; grants?: GrantState[]; enabled?: boolean; allowed?: boolean;
  oracleDisabled?: boolean; simulationFails?: boolean; routesAllowed?: boolean;
} = {}) {
  const grants = options.grants ?? [];
  const readContract = vi.fn(async ({ functionName, args }: { functionName: string; args?: [Address | bigint] }) => {
    switch (functionName) {
      case "owner": return options.owner ?? account;
      case "nextGrantId": return grants.reduce((next, grant) => grant.grantId >= next ? grant.grantId + 1n : next, 1n);
      case "grantInvalidated": return false;
      case "requireOracle": return undefined; // Old fixture vault.
      case "getGrant": return grants.find((g) => g.grantId === args?.[0]) ?? { ...oldGrant, operator: zeroAddress };
      case "getToken": {
        const token = tokens.find((t) => t.token === args?.[0]);
        if (!token) return { allowed: false, oracleCheckDisabled: false, feed: zeroAddress, maxStaleness: 0, maxSpreadBps: 0 };
        return { ...token, allowed: options.allowed ?? token.allowed, oracleCheckDisabled: options.oracleDisabled ?? false };
      }
      case "isAdapterEnabled": return options.enabled ?? true;
      case "isRouteAllowed": return options.routesAllowed ?? true;
      default: throw new Error("Unexpected method");
    }
  });
  const getCode = vi.fn().mockResolvedValue(options.code);
  const call = options.simulationFails ? vi.fn().mockRejectedValue(new Error("reverted"))
    : vi.fn().mockResolvedValue({ data: "0x" });
  const client = {
    getBlock: vi.fn().mockResolvedValue({ number: blockNumber, timestamp: now }),
    getChainId: vi.fn().mockResolvedValue(chainId),
    getCode, readContract, call,
  };
  const context: ReviewContext = { client: client as unknown as PublicClient, chainId, vault, account, now };
  return { context, client };
}

async function pairing(grant: Record<string, unknown> | null = wireGrant, overrides?: { vault?: Address }) {
  const initialProposalBase64 = grant && jsonBase64({ schemaVersion: "1", kind: "permit.grant", grant });
  const message = {
    vault: overrides?.vault ?? vault, operator: operator.address, reporter: reporter.address,
    issuedAt: now, expiresAt: expiry, playbookHash: zeroHash,
    initialProposalHash: initialProposalBase64 ? keccak256(Buffer.from(initialProposalBase64, "base64")) : zeroHash,
  };
  const typed = byoTypedData("AgentPairing", chainId, message);
  return {
    schemaVersion: "1", chainId, pairing: { ...message, issuedAt: now.toString(), expiresAt: expiry.toString() },
    operatorSignature: await operator.signTypedData(typed), reporterSignature: await reporter.signTypedData(typed),
    ...(initialProposalBase64 ? { initialProposalBase64 } : {}),
  };
}

async function signAuthorization(revoke = false): Promise<AuthorizationRequest> {
  const unsigned = {
    schemaVersion: "1", chainId, signature: "0x",
    authorization: {
      vault, operator: operator.address, reporter: revoke ? zeroAddress : reporter.address,
      grantId: "7", nonce: revoke ? "2" : "1", expiresAt: revoke ? "0" : expiry.toString(),
    },
  } as const;
  return { ...unsigned, signature: await operator.signTypedData(typedMessage(unsigned)) };
}

async function request(kind: "permit.grant" | "permit.change" | "permit.revoke", authorization?: AuthorizationRequest) {
  const payloadFields = kind === "permit.revoke" ? { grantIds: ["7"] }
    : kind === "permit.change" ? { replaceGrantIds: ["7"], grant: wireGrant } : { grant: wireGrant };
  const payloadBase64 = jsonBase64({ schemaVersion: "1", kind, ...payloadFields });
  const signer = authorization ? reporter : operator;
  const message = {
    vault, operator: operator.address, proposer: signer.address, nonce: 1n, issuedAt: now,
    expiresAt: expiry, kind, payloadHash: keccak256(Buffer.from(payloadBase64, "base64")), playbookHash: zeroHash,
    basedOnBlock: blockNumber, stateHash: stateHash({
      grants: kind === "permit.grant" ? [] : [oldGrant],
      tokens: kind === "permit.revoke" ? [] : tokens,
      adapters: kind === "permit.revoke" ? [] : adapters,
    }),
  };
  return {
    schemaVersion: "1", chainId, payloadBase64,
    proposal: {
      ...message, nonce: "1", issuedAt: now.toString(), expiresAt: expiry.toString(), basedOnBlock: blockNumber.toString(),
    },
    signature: await signer.signTypedData(byoTypedData("AgentProposal", chainId, message)),
    ...(authorization ? { authorization } : {}),
  };
}

const decode = (data: Hex) => decodeFunctionData({ abi: frogVaultAbi, data });
function calls(data: Hex) {
  const batch = decode(data);
  if (batch.functionName !== "multicall") throw new Error("Expected multicall");
  return batch.args[0].map(decode);
}
afterEach(() => vi.unstubAllGlobals());

describe("BYO owner review", () => {
  it("pairs, matches the fingerprint, and builds setup and grant calls from verified fields", async () => {
    const { context, client } = rpc({ enabled: false, allowed: false });
    const review = await reviewPairingFragment(fragment(await pairing()), context);
    expect(review.risk).toBe("Check carefully");
    if (!review.transaction) throw new Error(JSON.stringify(review));
    const built = calls(review.transaction.data);
    expect(built.map((call) => call.functionName)).toEqual(["setTokens", "setAdapter", "grant"]);
    expect(built[0].args).toEqual([[stable, asset].map(({ address, feed, maxSpreadBps, maxStaleness }) => ({
      token: getAddress(address), config: { allowed: true, oracleCheckDisabled: false, feed: getAddress(feed), maxSpreadBps, maxStaleness },
    }))]);
    expect(built[1]).toEqual({ functionName: "setAdapter", args: [getAddress(adapter), true] });
    expect(built[2].args?.[0]).toMatchObject([{ operator: operator.address, routeHashes: [feeRoute], totalBudget: 20_000_000n }]);
    expect(client.call).toHaveBeenCalledWith({ account, to: vault, data: review.transaction.data, value: 0n });
    expect(review.pairing.fingerprint.words).toHaveLength(4);
    expect(client.getCode).toHaveBeenCalledWith({ address: operator.address.toLowerCase(), blockNumber });
  });

  it("requires explicit replacement of all existing active permissions", async () => {
    const { context } = rpc({ grants: [oldGrant] });
    const link = fragment(await pairing());
    const initial = await reviewPairingFragment(link, context);
    expect(initial).toEqual({ risk: "Blocked", code: "replace-required", activeGrantIds: [7n] });
    const replaced = await reviewPairingFragment(link, context, { replaceGrantIds: [7n] });
    expect(replaced.transaction && calls(replaced.transaction.data).map((call) => call.functionName))
      .toEqual(["revoke", "grant"]);
  });

  it("distinguishes pairing without a proposal from a signable request", async () => {
    const { context, client } = rpc();
    const review = await reviewPairingFragment(fragment(await pairing(null)), context);
    expect(review.risk).toBe("Check carefully");
    expect(review.transaction).toBeUndefined();
    expect(client.call).not.toHaveBeenCalled();
  });

  it("does not consume raw calldata at either the wire boundary or the builder", async () => {
    const { context, client } = rpc();
    const raw = await pairing();
    for (const injected of [
      { ...raw, calldata: "0xdeadbeef" },
      await pairing({ ...wireGrant, calldata: "0xdeadbeef" }),
    ]) {
      const review = await reviewPairingFragment(fragment(injected), context);
      expect(review.risk).toBe("Blocked");
      expect(review.transaction).toBeUndefined();
    }
    expect(client.call).not.toHaveBeenCalled();
    const link = fragment(raw);
    const review = await reviewPairingFragment(link, context);
    const withExtra = await reviewPairingFragment(link, context, {
      tighten: { maxAmountPerTrade: 8_000_000n, ...{ calldata: "0xdeadbeef", operator: account } },
    });
    expect(review.transaction?.data).toBeDefined();
    expect(withExtra.transaction).toEqual(review.transaction);
  });

  it("blocks altered operators, owner operators, vault operators and operators with code", async () => {
    const raw = await pairing();
    const { context, client } = rpc();
    const altered = await reviewPairingFragment(fragment({ ...raw, pairing: { ...raw.pairing, operator: account } }), context);
    expect(altered).toEqual({ risk: "Blocked", code: "signer-mismatch" });
    const wrongReporter = await reviewPairingFragment(fragment({ ...raw, reporterSignature: raw.operatorSignature }), context);
    expect(wrongReporter).toEqual({ risk: "Blocked", code: "signer-mismatch" });
    expect(client.readContract).not.toHaveBeenCalled();
    const own = rpc({ owner: operator.address });
    expect(await reviewPairingFragment(fragment(raw), { ...own.context, account: operator.address }))
      .toEqual({ risk: "Blocked", code: "operator-is-owner" });
    expect(await reviewPairingFragment(fragment(await pairing(wireGrant, { vault: operator.address })),
      { ...context, vault: operator.address })).toEqual({ risk: "Blocked", code: "operator-is-vault" });
    expect(await reviewPairingFragment(fragment(raw), rpc({ code: "0x6000" }).context))
      .toEqual({ risk: "Blocked", code: "operator-has-code" });
  });

  it("blocks unpinned contracts, pairs, and routes before returning a transaction", async () => {
    const { context, client } = rpc();
    for (const [grant, code] of [
      [{ ...wireGrant, adapter: account }, "adapter-not-reviewed"],
      [{ ...wireGrant, tokenIn: pinned.tokens.tWETH.address, routeHashes: [routeHash(encodeTokenPair(pinned.tokens.tWETH.address, asset.address))] }, "token-not-reviewed"],
      [{ ...wireGrant, routeHashes: [feeRoute, zeroHash] }, "route-not-reviewed"],
    ] as const) {
      expect(await reviewPairingFragment(fragment(await pairing(grant)), context)).toEqual({ risk: "Blocked", code });
    }
    expect(client.call).not.toHaveBeenCalled();
  });

  it("reviews a price-check-off grant through a plain adapter as unbounded-price: Dangerous on testnets", async () => {
    // Hedera testnet's pinned adapter is a plain one, so nothing on-chain bounds the price with the check off.
    const review = await reviewPairingFragment(fragment(await pairing()), rpc({ oracleDisabled: true }).context);
    expect(review).toMatchObject({ risk: "Dangerous", priceBound: "unbounded" });
    const checked = await reviewPairingFragment(fragment(await pairing()), rpc().context);
    expect(checked).toMatchObject({ priceBound: "vault-floor" });
  });

  it("simulates allowed selections, classifies risk, and permits date, amount, and rate tightening only", async () => {
    const { context } = rpc();
    const link = fragment(await pairing({ ...wireGrant, totalBudget: "30000000", expiry: (now + 15n * 86_400n).toString() }));
    expect((await reviewPairingFragment(link, context)).risk).toBe("Dangerous");
    const tightened = await reviewPairingFragment(link, context, { tighten: { expiry, totalBudget: 20_000_000n } });
    expect(tightened.risk).toBe("Check carefully");
    expect(tightened.transaction && calls(tightened.transaction.data).at(-1)?.args?.[0])
      .toMatchObject([{ expiry, totalBudget: 20_000_000n }]);
    expect(await reviewPairingFragment(link, context, { tighten: { windowSeconds: 1 } }))
      .toEqual({ risk: "Blocked", code: "invalid-tightening" });
    expect(await reviewPairingFragment(link, rpc({ simulationFails: true }).context))
      .toEqual({ risk: "Blocked", code: "simulation-failed" });
  });

  it("builds typed inbox grant, change, and revoke, and reports latest state drift", async () => {
    const initial = rpc();
    const grant = await reviewProposalFragment(fragment(await request("permit.grant")), initial.context);
    expect(grant).toMatchObject({ risk: "Check carefully", stateChanged: false, blockNumber });
    const current = rpc({ grants: [oldGrant] });
    const changeLink = fragment(await request("permit.change"));
    const change = await reviewProposalFragment(changeLink, current.context);
    expect(change).toMatchObject({ risk: "Routine", stateChanged: false });
    expect(change.transaction && calls(change.transaction.data).map((call) => call.functionName)).toEqual(["revoke", "grant"]);
    expect(current.client.readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: "getGrant", blockNumber }));
    expect(current.client.readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: "getToken", blockNumber }));
    const used = rpc({ grants: [{ ...oldGrant, spent: oldGrant.spent + 1n }] });
    expect(await reviewProposalFragment(changeLink, used.context)).toMatchObject({ risk: "Check carefully", stateChanged: true });
    const revokeLink = fragment(await request("permit.revoke"));
    const revoke = await reviewProposalFragment(revokeLink, current.context);
    expect(revoke.risk).toBe("Routine");
    expect(revoke.transaction && decode(revoke.transaction.data)).toEqual({ functionName: "revoke", args: [[7n]] });
    expect(await reviewProposalFragment(revokeLink, rpc({ grants: [{ ...oldGrant, operator: account }] }).context))
      .toEqual({ risk: "Blocked", code: "grant-operator-mismatch" });
  });

  it("requires a live grant and latest non-revoked signed authorization for a reporter request", async () => {
    const auth = await signAuthorization();
    const link = fragment(await request("permit.change", auth));
    const good = vi.fn().mockImplementation(() => Response.json(auth));
    vi.stubGlobal("fetch", good);
    expect((await reviewProposalFragment(link, rpc({ grants: [oldGrant] }).context)).risk).toBe("Routine");
    expect(good).toHaveBeenCalledWith(new URL("/v1/vaults/" + vault + "/grants/7/authorization", pinned.readApiUrl), expect.anything());
    expect(await reviewProposalFragment(link, rpc({ grants: [{ ...oldGrant, revoked: true }] }).context))
      .toEqual({ risk: "Blocked", code: "reporter-not-authorized" });
    const revocation = await signAuthorization(true);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Response.json(revocation)));
    expect(await reviewProposalFragment(link, rpc({ grants: [oldGrant] }).context))
      .toEqual({ risk: "Blocked", code: "reporter-not-authorized" });
  });
});

it("checks strict JSON before signatures, checks the bound chain, and keeps time outside signed verification", async () => {
  const raw = await pairing();
  const encoded = Buffer.from(JSON.stringify(raw).replace('"chainId":296', '"chainId":296,"chainId":296')).toString("base64url");
  await expect(verifyPairingBundle(decodeFragment(encoded), chainId)).rejects.toMatchObject({ code: "malformed" });
  await expect(verifyPairingBundle(decodeFragment(fragment(raw)), 84532)).rejects.toMatchObject({ code: "chain-mismatch" });
  const { context } = rpc();
  expect(await reviewPairingFragment(fragment(raw), { ...context, now: now - 301n }))
    .toEqual({ risk: "Blocked", code: "clock-skew" });
  const proposal = fragment(await request("permit.revoke"));
  await expect(verifyProposalRequest(decodeFragment(proposal), chainId)).resolves.toHaveProperty("proposal.operator");
  expect(await reviewProposalFragment(proposal, { ...context, now: expiry + 1n }))
    .toEqual({ risk: "Blocked", code: "expired" });
});
