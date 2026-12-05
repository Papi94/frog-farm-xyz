import { concatHex, keccak256, stringToBytes, zeroHash, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { getChainConfig } from "@/config/chains";
import { SWAP_SELECTOR } from "../adapterChecks";
import { ADAPTER_ENABLE_KIND, isAdapterProposalBytes, verifyAdapterProposalRequest } from "./adapterProposal";
import { encodeFragmentBytes, decodeFragment } from "./bundle";
import { stateHash } from "./stateHash";
import { byoTypedData } from "./verify";

const CHAIN = 84532;
const config = getChainConfig(CHAIN)!;
const [tokenA, tokenB] = config.tokens;
// Deterministic test keys derived at runtime, never real keys.
const operatorKey = keccak256(stringToBytes("frog-farm adapter test operator"));
const operator = privateKeyToAccount(operatorKey);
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
