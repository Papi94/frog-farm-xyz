import { concatHex, keccak256, stringToBytes, toFunctionSelector, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import adapterVectors from "../../../../../schemas/byo/adapter-vectors.json";
import { getChainConfig } from "@/config/chains";
import { SWAP_SELECTOR } from "../adapterChecks";
import { encodeSetAdapter } from "../vaultCalls";
import {
  ADAPTER_ENABLE_KIND,
  isAdapterProposalBytes,
  parseAdapterEnablePayload,
  reviewAdapterProposal,
  verifyAdapterProposalRequest,
} from "./adapterProposal";
import { ByoError, encodeFragmentBytes, decodeFragment } from "./bundle";
import { stateHash } from "./stateHash";
import { byoTypedData } from "./verify";

type AdapterVectorCase = {
  name: string;
  vector: {
    bundleJSON?: string; bundle?: { chainId: number }; link?: string; expectedError?: string; digest?: string;
    payload?: string; authorizationDigest?: string;
    state?: { adapters: { adapter: string; enabled: boolean }[]; stateHash: string };
  };
};

const CHAIN = 84532;
const config = getChainConfig(CHAIN)!;
const [tokenA, tokenB] = config.tokens;
// Deterministic test keys derived at runtime, never real keys.
const operatorKey = keccak256(stringToBytes("frog-farm adapter test operator"));
const ownerKey = keccak256(stringToBytes("frog-farm adapter test owner"));
const operator = privateKeyToAccount(operatorKey);
const owner = privateKeyToAccount(ownerKey);
const VAULT = "0x00000000000000000000000000000000000ba017" as Address;
const ADAPTER = "0x00000000000000000000000000000000000ada97" as Address;
const CODE = concatHex(["0x60003560e01c8063", SWAP_SELECTOR, "0x1461010057", "0x5f80fd", "0x00fe"]);

function payloadJson(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "1",
    kind: ADAPTER_ENABLE_KIND,
    chainId: CHAIN,
    vault: VAULT,
    adapter: ADAPTER,
    codehash: keccak256(CODE),
    sourceUrl: "https://repo.sourcify.dev/84532/0x00000000000000000000000000000000000ada97",
    routeEncoding: "uniswap-v3-path",
    pairs: [{ tokenIn: tokenA!.address, tokenOut: tokenB!.address }],
    purpose: "Trade tUSDC for tWBTC through my own pool",
    ...overrides,
  };
}

const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

async function signedRequest(payload: unknown, options: { now: bigint; stateHash?: Hex } = { now: 1_800_000_000n }) {
  const payloadBytes = bytesOf(payload);
  const message = {
    vault: VAULT, operator: operator.address.toLowerCase() as Address, proposer: operator.address.toLowerCase() as Address,
    nonce: 7n, issuedAt: options.now - 60n, expiresAt: options.now + 3600n, kind: ADAPTER_ENABLE_KIND,
    payloadHash: keccak256(payloadBytes), playbookHash: zeroHash, basedOnBlock: 90n,
    stateHash: options.stateHash ?? stateHash({ grants: [], tokens: [], adapters: [{ adapter: ADAPTER, enabled: false }] }),
  };
  const typed = byoTypedData("AgentProposal", CHAIN, message);
  const signature = await operator.signTypedData(typed as Parameters<typeof operator.signTypedData>[0]);
  const request = {
    schemaVersion: "1", chainId: CHAIN,
    proposal: Object.fromEntries(Object.entries(message).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
    payloadBase64: Buffer.from(payloadBytes).toString("base64"),
    signature,
  };
  return decodeFragment(encodeFragmentBytes(bytesOf(request)));
}

function code(error: () => unknown) {
  try {
    error();
  } catch (e) {
    return e instanceof ByoError ? e.code : "other";
  }
  return "none";
}

describe("adapter.enable payload", () => {
  it("parses a valid payload with lowercase addresses", () => {
    const parsed = parseAdapterEnablePayload(bytesOf(payloadJson({ adapter: ADAPTER.toUpperCase().replace("0X", "0x") })), CHAIN);
    expect(parsed.adapter).toBe(ADAPTER);
    expect(parsed.pairs).toHaveLength(1);
  });

  it.each([
    ["wrong chain", { chainId: 296 }],
    ["zero adapter", { adapter: zeroAddress }],
    ["adapter is the vault", { adapter: VAULT }],
    ["uppercase codehash", { codehash: keccak256(CODE).toUpperCase().replace("0X", "0x") }],
    ["http source", { sourceUrl: "http://example.com/a" }],
    ["unknown route encoding", { routeEncoding: "uniswap-v4-poolkey" }],
    ["custom without vectors", { routeEncoding: "custom" }],
    ["too many pairs", { pairs: Array.from({ length: 5 }, (_, i) => ({ tokenIn: tokenA!.address, tokenOut: `0x${String(i + 1).padStart(40, "0")}` })) }],
    ["same token in and out", { pairs: [{ tokenIn: tokenA!.address, tokenOut: tokenA!.address }] }],
    ["a pair that trades the vault itself", { pairs: [{ tokenIn: VAULT, tokenOut: tokenB!.address }] }],
    ["a pair that buys the vault itself", { pairs: [{ tokenIn: tokenA!.address, tokenOut: VAULT }] }],
    ["purpose with markup", { purpose: "<b>trade</b>" }],
    ["purpose too long", { purpose: "a".repeat(141) }],
    ["extra field", { extra: 1 }],
  ])("rejects %s", (_, overrides) => {
    expect(code(() => parseAdapterEnablePayload(bytesOf(payloadJson(overrides)), CHAIN))).toBe("payload-invalid");
  });

  it.each([
    ["an Arabic letter mark", "trade\u061Cnow"],
    ["a zero-width space", "trade\u200Bnow"],
    ["a soft hyphen", "trade\u00ADnow"],
    ["a line separator", "trade\u2028now"],
    ["a byte order mark", "\uFEFFtrade"],
    ["a tag character outside the BMP", "trade\u{E0001}now"],
  ])("rejects a purpose with %s", (_, purpose) => {
    expect(code(() => parseAdapterEnablePayload(bytesOf(payloadJson({ purpose })), CHAIN))).toBe("payload-invalid");
  });

  it("accepts custom routes with test vectors", () => {
    const parsed = parseAdapterEnablePayload(bytesOf(payloadJson({ routeEncoding: "custom", routeVectors: ["0xabcd"] })), CHAIN);
    expect(parsed.routeVectors).toEqual(["0xabcd"]);
  });
});

describe("adapter.enable request", () => {
  it("verifies the operator's EIP-712 signature and payload hash", async () => {
    const bytes = await signedRequest(payloadJson());
    expect(isAdapterProposalBytes(bytes)).toBe(true);
    const verified = await verifyAdapterProposalRequest(bytes, CHAIN);
    expect(verified.proposal.kind).toBe("adapter.enable");
    expect(verified.payload.adapter).toBe(ADAPTER);
    await expect(verifyAdapterProposalRequest(bytes, 296)).rejects.toMatchObject({ code: "chain-mismatch" });
  });

  it("is operator-only: a reporter-signed adapter.enable is refused before any signature work", async () => {
    const bytes = await signedRequest(payloadJson());
    const request = JSON.parse(new TextDecoder().decode(bytes)) as { proposal: { proposer: string }; signature: string };
    request.proposal.proposer = "0x00000000000000000000000000000000000000aa";
    // The signature is left stale on purpose: the kind rule must refuse first.
    await expect(verifyAdapterProposalRequest(bytesOf(request), CHAIN)).rejects.toMatchObject({ code: "reporter-not-authorized" });
  });

  it("rejects a payload whose vault differs from the signed vault", async () => {
    const bytes = await signedRequest(payloadJson({ vault: "0x00000000000000000000000000000000000ba018" }));
    await expect(verifyAdapterProposalRequest(bytes, CHAIN)).rejects.toMatchObject({ code: "payload-invalid" });
  });
});

describe("reviewAdapterProposal", () => {
  const now = 1_800_000_000n;
  function client(options: { enabled?: boolean; adapterCode?: Hex; callFails?: boolean; adapter?: Address } = {}) {
    const adapterCode = options.adapterCode ?? CODE;
    return {
      getChainId: vi.fn(async () => CHAIN),
      getBlock: vi.fn(async () => ({ number: 100n, timestamp: now })),
      getCode: vi.fn(async ({ address }: { address: Address }) =>
        address.toLowerCase() === (options.adapter ?? ADAPTER) ? adapterCode : address.toLowerCase() === VAULT ? "0x6000" : undefined),
      getStorageAt: vi.fn(async () => zeroHash),
      call: vi.fn(async () => {
        if (options.callFails) throw new Error("revert");
        return { data: "0x" };
      }),
      readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
        switch (functionName) {
          case "isVault": return true;
          case "owner": return owner.address;
          case "isAdapterEnabled": return options.enabled ?? false;
          case "nextGrantId": return 1n;
          case "getToken": return { allowed: true, oracleCheckDisabled: false, feed: zeroAddress, maxSpreadBps: 50, maxStaleness: 3600 };
          default: throw new Error(`unexpected read ${functionName}`);
        }
      }),
    };
  }
  const sourcify = async () => new Response(JSON.stringify({ match: "exact_match", address: ADAPTER, chainId: String(CHAIN), abi: [] }), { status: 200 });

  async function review(c: ReturnType<typeof client>, account: Address | null = owner.address, overrides: Record<string, unknown> = {}) {
    const bytes = await signedRequest(payloadJson(overrides), { now });
    return reviewAdapterProposal(bytes, {
      client: c as never, chainId: CHAIN, vault: VAULT, account: account ?? undefined, now, fetchImpl: sourcify,
    });
  }

  it("runs the checks, reads the spread and simulates setAdapter(adapter, true) from the owner", async () => {
    const c = client();
    const result = await review(c);
    if (result.status !== "review") throw new Error(`blocked: ${result.code}`);
    expect(result.report.tier).toBe("checks-passed");
    expect(result.stateChanged).toBe(false);
    expect(result.risk.pairs[0]!.spreadBps).toBe(100);
    expect(result.risk.grantCount).toBe(0);
    expect(result.transaction?.data).toBe(encodeSetAdapter(ADAPTER, true));
    expect(result.transaction?.to).toBe(VAULT);
    expect(c.call).toHaveBeenCalledWith(expect.objectContaining({ account: owner.address, to: VAULT, data: encodeSetAdapter(ADAPTER, true) }));
  });

  it("offers no transaction without a wallet, for a blocked adapter, or when it is already on", async () => {
    const preview = await review(client(), null);
    expect(preview.status).toBe("review");
    expect(preview.status === "review" && preview.transaction).toBe(undefined);
    const proxyCode = concatHex(["0x363d3d373d3d3d363d73", ADAPTER, "0x5af43d82803e903d91602b57fd5bf3"]);
    const blockedReview = await review(client({ adapterCode: proxyCode }));
    expect(blockedReview.status === "review" && blockedReview.report.tier).toBe("blocked");
    expect(blockedReview.status === "review" && blockedReview.transaction).toBe(undefined);
    const on = await review(client({ enabled: true }));
    expect(on.status === "review" && on.alreadyEnabled).toBe(true);
    expect(on.status === "review" && on.stateChanged).toBe(true);
    expect(on.status === "review" && on.transaction).toBe(undefined);
  });

  it("never shows a manifest adapter as Reviewed when the signed manifest pins no codehash", async () => {
    // The shipped manifest lists the Base Sepolia UniswapV3Adapter at tier 0 without a codehash.
    const listed = "0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1" as Address;
    const sourcifyFor = async () => new Response(JSON.stringify({ match: "exact_match", address: listed, chainId: String(CHAIN), abi: [] }), { status: 200 });
    const result = await reviewAdapterProposal(await signedRequest(payloadJson({ adapter: listed }), { now }), {
      client: client({ adapter: listed }) as never, chainId: CHAIN, vault: VAULT, account: owner.address, now, fetchImpl: sourcifyFor,
    });
    if (result.status !== "review") throw new Error(result.code);
    expect(result.report.inManifest).toBe(true);
    expect(result.report.tier).toBe("checks-passed");
  });

  it("blocks when the owner simulation fails or the wallet is not the owner", async () => {
    expect(await review(client({ callFails: true }))).toMatchObject({ status: "blocked", code: "simulation-failed" });
    expect(await review(client(), "0x00000000000000000000000000000000000000aa")).toMatchObject({ status: "blocked", code: "owner-mismatch" });
  });

  it("never reads owner functions from an owner()-bearing adapter as a pass", async () => {
    const owned = concatHex(["0x60003560e01c8063", SWAP_SELECTOR, "0x14610100578063", toFunctionSelector("owner()"), "0x1461010057", "0x00"]);
    const result = await review(client({ adapterCode: owned }));
    // The proposal promised CODE's hash, so check a fails too; either way the tier is blocked.
    expect(result.status === "review" && result.report.tier).toBe("blocked");
  });
});

describe("shared adapter.enable vectors from the Go generator", () => {
  for (const { name, vector } of adapterVectors.cases as AdapterVectorCase[]) {
    it(name, async () => {
      if (!vector.bundleJSON) {
        const raw = vector.state!;
        const state = {
          grants: [], tokens: [],
          adapters: raw.adapters.map((a) => ({ adapter: a.adapter as Address, enabled: a.enabled })),
        };
        expect(stateHash(state)).toBe(raw.stateHash);
        return;
      }
      const bytes = new TextEncoder().encode(vector.bundleJSON);
      if (vector.link) expect(decodeFragment(new URL(vector.link).hash)).toEqual(bytes);
      expect(isAdapterProposalBytes(bytes)).toBe(true);
      if (vector.expectedError) {
        await expect(verifyAdapterProposalRequest(bytes, vector.bundle!.chainId)).rejects.toMatchObject({ code: vector.expectedError });
        return;
      }
      const verified = await verifyAdapterProposalRequest(bytes, adapterVectors.chainId);
      expect(verified.digest).toBe(vector.digest);
      expect(new TextDecoder().decode(verified.payloadBytes)).toBe(vector.payload);
      if (vector.authorizationDigest) expect(verified.authorizationDigest).toBe(vector.authorizationDigest);
      if (vector.state) {
        const adapters = vector.state.adapters.map((a) => ({ adapter: a.adapter as Address, enabled: a.enabled }));
        expect(stateHash({ grants: [], tokens: [], adapters })).toBe(vector.state.stateHash);
        expect(verified.proposal.stateHash).toBe(vector.state.stateHash);
      }
    });
  }
});

describe("shared adapter.enable payload schema fixtures", () => {
  const dirs = new URL("../../../../../schemas/examples/byo/proposal.adapter.enable.v1/", import.meta.url);
  for (const status of ["valid", "invalid"] as const) {
    const dir = new URL(status + "/", dirs);
    for (const file of readdirSync(dir)) {
      it(status + " " + file, () => {
        const bytes = readFileSync(new URL(file, dir));
        const raw = JSON.parse(bytes.toString("utf8")) as { chainId?: unknown };
        const chainId = typeof raw.chainId === "number" ? raw.chainId : CHAIN;
        const parse = () => parseAdapterEnablePayload(bytes, chainId);
        if (status === "valid") expect(parse().kind).toBe(ADAPTER_ENABLE_KIND);
        else expect(parse).toThrow("payload-invalid");
      });
    }
  }
});
