import {
  concatHex,
  encodeAbiParameters,
  keccak256,
  stringToBytes,
  toFunctionSelector,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getChainConfig } from "@/config/chains";
import { SWAP_SELECTOR } from "../adapterChecks";
import { ADAPTER_ENABLE_KIND } from "./adapterProposal";
import type { AgentAdapterContext } from "./agentAdapterGrant";
import { encodeFragmentBytes, type GrantFields, type ProposalRequestWire } from "./bundle";
import { stateHash } from "./stateHash";
import { byoTypedData } from "./verify";

/**
 * Test and story fixtures: the Aave V3 supply adapter from PR #105 on Base Sepolia, a signed adapter.enable request,
 * a signed permit.grant for it, and a read-only mock client. Keys are derived from fixed strings at runtime; they are
 * test keys, never real ones. Not used by the app.
 */

export const CHAIN = 84532;
export const config = getChainConfig(CHAIN)!;
export const now = 1_796_500_000n;
export const operator = privateKeyToAccount(keccak256(stringToBytes("frog-farm agent grant test operator")));
export const otherOperator = privateKeyToAccount(keccak256(stringToBytes("frog-farm agent grant test other operator")));
export const owner = privateKeyToAccount(keccak256(stringToBytes("frog-farm agent grant test owner")));
export const VAULT = "0x00000000000000000000000000000000000ba017" as Address;
// The Aave V3 supply adapter from PR #105 and its Base Sepolia reserve.
export const ADAPTER = "0x53f83578d4cb189659d8ec6192879cc6a6f47736" as Address;
export const POOL = "0x8bab6d1b75f19e9ed9fce8b9bd338844ff79ae27" as Address;
export const USDC = "0xba50cd2a20f6da35d788639e581bca8d0b5d4d5f" as Address;
export const AUSDC = "0x10f1a9d11cdf50041f3f8cb7191cbe2f31750acc" as Address;
export const FEED = "0xd30e2101a97dcbaebcbc04f14c3f624e67a35165" as Address;
export const SUPPLY_ROUTE = encodeAbiParameters([{ type: "uint8" }, { type: "address" }], [1, POOL]);
export const WITHDRAW_ROUTE = encodeAbiParameters([{ type: "uint8" }, { type: "address" }], [2, POOL]);

/** Aave-shaped runtime code: a dispatcher with swap, SUPPLY(), WITHDRAW() and pool(), and nothing else. */
export function dispatcher(...signatures: string[]): Hex {
  const selectors = [SWAP_SELECTOR, ...signatures.map((s) => toFunctionSelector(s))];
  return concatHex(["0x60003560e01c", ...selectors.map((sel) => concatHex(["0x8063", sel, "0x1461010057"])), "0x5f80fd00fe"]);
}
export const CODE = dispatcher("SUPPLY()", "WITHDRAW()", "pool()");
export const CODEHASH = keccak256(CODE);

export const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

export async function signed(
  kind: string, payload: unknown, signer = operator, stateHashValue: Hex = zeroHash,
  options: { nonce?: bigint; claimedOperator?: Address } = {},
): Promise<ProposalRequestWire> {
  const payloadBytes = bytesOf(payload);
  const message = {
    vault: VAULT,
    operator: (options.claimedOperator ?? signer.address).toLowerCase() as Address,
    proposer: (options.claimedOperator ?? signer.address).toLowerCase() as Address,
    nonce: options.nonce ?? (kind === ADAPTER_ENABLE_KIND ? 3n : 4n), issuedAt: now - 60n, expiresAt: now + 3600n, kind,
    payloadHash: keccak256(payloadBytes), playbookHash: zeroHash, basedOnBlock: 90n, stateHash: stateHashValue,
  };
  const typed = byoTypedData("AgentProposal", CHAIN, message);
  const signature = await signer.signTypedData(typed as Parameters<typeof signer.signTypedData>[0]);
  return {
    schemaVersion: "1", chainId: CHAIN,
    proposal: Object.fromEntries(Object.entries(message).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])) as ProposalRequestWire["proposal"],
    payloadBase64: btoa(String.fromCharCode(...payloadBytes)),
    signature,
  };
}

export function adapterEnable(
  overrides: Record<string, unknown> = {}, signer = operator, options: { nonce?: bigint; claimedOperator?: Address } = {},
) {
  return signed(ADAPTER_ENABLE_KIND, {
    schemaVersion: "1", kind: ADAPTER_ENABLE_KIND, chainId: CHAIN, vault: VAULT, adapter: ADAPTER, codehash: CODEHASH,
    sourceUrl: `https://repo.sourcify.dev/${CHAIN}/${ADAPTER}`, routeEncoding: "custom", routeVectors: [SUPPLY_ROUTE, WITHDRAW_ROUTE],
    pairs: [{ tokenIn: USDC, tokenOut: AUSDC }, { tokenIn: AUSDC, tokenOut: USDC }], purpose: "Lend idle USDC on Aave V3",
    ...overrides,
  }, signer, zeroHash, options);
}

export const GRANT: GrantFields = {
  adapter: ADAPTER, tokenIn: USDC, tokenOut: AUSDC, maxAmountPerTrade: 50_000_000n, totalBudget: 500_000_000n,
  expiry: now + 30n * 86_400n, maxExecutionsPerWindow: 4, windowSeconds: 3600, routeHashes: [keccak256(SUPPLY_ROUTE)],
};

export interface ClientOptions {
  enabled?: boolean;
  code?: Hex;
  slot?: Partial<Record<Hex, Hex>>;
  token?: Partial<{ allowed: boolean; oracleCheckDisabled: boolean; maxSpreadBps: number; maxStaleness: number }>;
  /** Seconds since the input feed last updated. Older than the token's maxStaleness reads as no fresh price. */
  priceAge?: bigint;
}

export function client(options: ClientOptions = {}) {
  const code = options.code ?? CODE;
  const token = { allowed: true, oracleCheckDisabled: false, feed: FEED, maxSpreadBps: 100, maxStaleness: 90_000, ...options.token };
  return {
    getChainId: async () => CHAIN,
    getBlock: async () => ({ number: 100n, timestamp: now }),
    getCode: async ({ address }: { address: Address }) =>
      address.toLowerCase() === ADAPTER ? code : address.toLowerCase() === VAULT ? ("0x6000" as Hex) : undefined,
    getStorageAt: async ({ slot }: { slot: Hex }) => options.slot?.[slot] ?? zeroHash,
    call: async ({ to, data }: { to: Address; data: Hex }) => {
      if (to.toLowerCase() === ADAPTER) {
        if (data === toFunctionSelector("SUPPLY()")) return { data: encodeAbiParameters([{ type: "uint256" }], [1n]) };
        if (data === toFunctionSelector("WITHDRAW()")) return { data: encodeAbiParameters([{ type: "uint256" }], [2n]) };
        if (data === toFunctionSelector("pool()")) return { data: encodeAbiParameters([{ type: "address" }], [POOL]) };
        throw new Error("revert");
      }
      return { data: "0x" as Hex };
    },
    readContract: async ({ functionName, address }: { functionName: string; address: Address }) => {
      switch (functionName) {
        case "isVault": return true;
        case "owner": return owner.address;
        case "isAdapterEnabled": return options.enabled ?? true;
        case "nextGrantId": return 1n;
        case "getToken": return token;
        case "isRouteAllowed": return false;
        case "symbol": return address.toLowerCase() === USDC ? "USDC" : "aBasSepUSDC";
        case "decimals": return address.toLowerCase() === FEED ? 8 : 6;
        case "latestRoundData": {
          const updatedAt = now - (options.priceAge ?? 100n);
          return [1n, 100_000_000n, updatedAt, updatedAt, 1n];
        }
        default: throw new Error(`unexpected read ${functionName}`);
      }
    },
  };
}

export const sourcify = async () => new Response(JSON.stringify({ match: "exact_match", address: ADAPTER, chainId: String(CHAIN), abi: [] }), { status: 200 });

export async function context(extra: Partial<AgentAdapterContext> = {}): Promise<AgentAdapterContext> {
  return { requests: [await adapterEnable()], fetchImpl: sourcify, ...extra };
}


const TOKEN_STATE = { allowed: true, oracleCheckDisabled: false, feed: FEED, maxSpreadBps: 100, maxStaleness: 90_000 };
/** The vault state the mock client reports for the grant: both tokens set up and the adapter on. */
export const GRANT_STATE_HASH = stateHash({
  grants: [],
  tokens: [{ token: USDC, ...TOKEN_STATE }, { token: AUSDC, ...TOKEN_STATE }],
  adapters: [{ adapter: ADAPTER, enabled: true }],
});

/** A signed permit.grant request for the Aave supply route, as a #fragment. */
export async function permitGrantFragment(grant: Record<string, unknown> = {}): Promise<string> {
  const wire = await signed("permit.grant", {
    schemaVersion: "1", kind: "permit.grant",
    grant: {
      adapter: ADAPTER, tokenIn: USDC, tokenOut: AUSDC, maxAmountPerTrade: "50000000", totalBudget: "500000000",
      expiry: String(now + 30n * 86_400n), maxExecutionsPerWindow: 4, windowSeconds: 3600, routeHashes: [keccak256(SUPPLY_ROUTE)],
      ...grant,
    },
  }, operator, GRANT_STATE_HASH);
  return encodeFragmentBytes(bytesOf(wire));
}
