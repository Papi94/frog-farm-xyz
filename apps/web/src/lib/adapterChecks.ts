import {
  hexToBytes,
  isAddress,
  keccak256,
  toFunctionSelector,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import manifest from "../../public/agents/v1/manifest.json";
import { same } from "./reports/envelopes";

/**
 * Browser checks for an agent-built swap adapter (BYO-AGENT-SPEC section 7). Every result comes from the chain or from
 * Sourcify directly. Nothing the agent sent is trusted except the codehash it promised, which check a compares.
 */

export type AdapterCheckId = "code" | "source" | "proxy" | "owner-functions" | "swap-selector" | "trade-test";
export type AdapterCheckStatus = "pass" | "fail" | "not-run";

export interface AdapterCheck {
  id: AdapterCheckId;
  label: string;
  status: AdapterCheckStatus;
  reason: string;
  /** True for check d, which reads the function list and can miss renamed controls. */
  heuristic?: boolean;
  link?: string;
}

/**
 * reviewed: listed in the signed manifest and its code matches.
 * checks-passed: not reviewed by Frog Farm, but checks a to e all pass.
 * incomplete: no check failed, but one of a to e could not run.
 * blocked: a check failed.
 */
export type AdapterTier = "reviewed" | "checks-passed" | "incomplete" | "blocked";

export interface AdapterCheckReport {
  adapter: Address;
  chainId: number;
  /** keccak256 of the runtime code read now, or undefined when there is no code. */
  liveCodehash?: Hex;
  checks: AdapterCheck[];
  tier: AdapterTier;
  inManifest: boolean;
}

// ---------------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------------

export const SWAP_SIGNATURE = "swap(address,address,uint256,uint256,address,bytes)";
export const SWAP_SELECTOR = toFunctionSelector(SWAP_SIGNATURE);

/** EIP-1967 and EIP-1822 storage slots. A non-zero word in any of them means the address forwards to other code. */
export const PROXY_SLOTS = {
  implementation: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  admin: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50",
  proxiable: "0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7",
} as const satisfies Record<string, Hex>;
export type ProxySlot = keyof typeof PROXY_SLOTS;

const SLOT_TEXT: Record<ProxySlot, string> = {
  implementation: "an EIP-1967 implementation address",
  admin: "an EIP-1967 admin address",
  beacon: "an EIP-1967 beacon address",
  proxiable: "an EIP-1822 proxiable slot",
};

const FORBIDDEN_OPCODES: Record<number, string> = { 0xf4: "DELEGATECALL", 0xf2: "CALLCODE", 0xff: "SELFDESTRUCT" };

/** Owner, upgrade and pause functions, matched by selector in the dispatcher. */
export const OWNER_FUNCTION_SIGNATURES = [
  "owner()",
  "transferOwnership(address)",
  "renounceOwnership()",
  "acceptOwnership()",
  "upgradeTo(address)",
  "upgradeToAndCall(address,bytes)",
  "pause()",
  "unpause()",
  "grantRole(bytes32,address)",
  "revokeRole(bytes32,address)",
] as const;
const OWNER_SELECTORS = new Map<Hex, string>(
  OWNER_FUNCTION_SIGNATURES.map((signature) => [toFunctionSelector(signature), signature.slice(0, signature.indexOf("("))]),
);
/** Function names in a verified ABI that give someone control over the adapter after it is enabled. */
const OWNER_NAME = /^(?:set[A-Z_0-9]|set$|pause|unpause|upgrade|owner$|transferOwnership|renounceOwnership|acceptOwnership|grantRole|revokeRole)/;

export const SOURCIFY_API = "https://sourcify.dev/server";
export const SOURCIFY_REPO = "https://repo.sourcify.dev";
const SOURCIFY_TIMEOUT_MS = 8_000;
const SOURCIFY_MAX_BYTES = 512 * 1024;

/** Chain ids where unreviewed adapters are never offered, whatever the chain config says. */
export const MAINNET_CHAIN_IDS: readonly number[] = [8453, 295];

// ---------------------------------------------------------------------------------------------------------------------
// Bytecode analysis
// ---------------------------------------------------------------------------------------------------------------------

const PUSH1 = 0x60;
const PUSH32 = 0x7f;
const EQ = 0x14;
const DUP1 = 0x80;
const DUP16 = 0x8f;

function bytesOf(code: Hex | Uint8Array): Uint8Array {
  return typeof code === "string" ? hexToBytes(code) : code;
}

/**
 * Removes the trailing Solidity or Vyper CBOR metadata. Its hash bytes are data, not code, and could read as 0xff or
 * 0xf4. The last two bytes give the CBOR length; the section must start with a CBOR map header.
 */
export function stripMetadata(code: Uint8Array): Uint8Array {
  if (code.length < 2) return code;
  const length = (code[code.length - 2]! << 8) | code[code.length - 1]!;
  const start = code.length - 2 - length;
  if (length === 0 || start < 0) return code;
  const head = code[start]!;
  // CBOR map with 1 to 7 entries (0xa1 to 0xa7), as solc and vyper emit.
  if (head < 0xa1 || head > 0xa7) return code;
  return code.subarray(0, start);
}

export interface OpcodeScan {
  /** DELEGATECALL, CALLCODE and SELFDESTRUCT opcodes outside PUSH data, with their byte offsets. */
  forbidden: { opcode: number; name: string; offset: number }[];
  /** 4-byte values pushed and then compared with EQ, which is how Solidity and Vyper dispatchers match selectors. */
  selectors: Set<Hex>;
}

/** Walks the runtime code opcode by opcode, skipping PUSH data so constants never count as opcodes. */
export function scanOpcodes(code: Hex | Uint8Array): OpcodeScan {
  const bytes = stripMetadata(bytesOf(code));
  const forbidden: OpcodeScan["forbidden"] = [];
  const selectors = new Set<Hex>();
  for (let i = 0; i < bytes.length; i++) {
    const op = bytes[i]!;
    if (op >= PUSH1 && op <= PUSH32) {
      const size = op - PUSH1 + 1;
      // The optimizer pushes a selector with leading zero bytes in fewer bytes, so accept PUSH1 to PUSH4.
      const next = bytes[i + size + 1];
      const compared = next === EQ || (next !== undefined && next >= DUP1 && next <= DUP16 && bytes[i + size + 2] === EQ);
      if (size <= 4 && compared) {
        let value = 0;
        for (let j = 1; j <= size; j++) value = value * 256 + bytes[i + j]!;
        selectors.add(`0x${value.toString(16).padStart(8, "0")}` as Hex);
      }
      i += size;
      continue;
    }
    const name = FORBIDDEN_OPCODES[op];
    if (name) forbidden.push({ opcode: op, name, offset: i });
  }
  return { forbidden, selectors };
}

/** Recognizes forwarding stubs: EIP-1167 minimal proxies, the PUSH0 form of EIP-7511, and EIP-7702 delegations. */
export function forwardingStub(code: Hex): "eip-1167" | "eip-7702" | undefined {
  const hex = code.toLowerCase();
  if (hex.startsWith("0x363d3d373d3d3d363d73") || hex.startsWith("0x365f5f375f5f365f73")) return "eip-1167";
  if (hex.startsWith("0xef0100") && hex.length === 2 + 2 * 23) return "eip-7702";
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------------------------------------------------

/** Check a: code exists and keccak256 of the runtime code equals the codehash the agent proposed. */
export function checkCode(code: Hex | undefined, expectedCodehash: Hex): AdapterCheck {
  const base = { id: "code", label: "Code matches" } as const;
  if (!code || code === "0x") return { ...base, status: "fail", reason: "There is no contract at this address." };
  const live = keccak256(code);
  if (live.toLowerCase() !== expectedCodehash.toLowerCase()) {
    return { ...base, status: "fail", reason: "The code at this address does not match the codehash your agent sent." };
  }
  return { ...base, status: "pass", reason: "The code at this address matches the codehash your agent sent." };
}

export type SourcifyLookup =
  | { status: "full" | "partial"; abi?: readonly unknown[] }
  | { status: "none" }
  | { status: "unavailable" };

export function sourcifyLink(chainId: number, adapter: Address): string {
  return `${SOURCIFY_REPO}/${chainId}/${adapter}`;
}

/** Check b: the source is verified on Sourcify, as a full or partial match. */
export function checkSource(lookup: SourcifyLookup, chainId: number, adapter: Address): AdapterCheck {
  const base = { id: "source", label: "Source is public", link: sourcifyLink(chainId, adapter) } as const;
  switch (lookup.status) {
    case "full":
      return { ...base, status: "pass", reason: "Sourcify has the full source, matched to this code." };
    case "partial":
      return { ...base, status: "pass", reason: "Sourcify has the source, matched to this code apart from its metadata." };
    case "none":
      return { id: "source", label: base.label, status: "fail", reason: "Sourcify has no verified source for this address." };
    case "unavailable":
      return { id: "source", label: base.label, status: "not-run", reason: "Could not reach Sourcify. Try again in a moment." };
  }
}

/** Check c: no proxy slots, no forwarding stub, and no DELEGATECALL, CALLCODE or SELFDESTRUCT outside PUSH data. */
export function checkProxy(code: Hex | undefined, slots: Partial<Record<ProxySlot, Hex | undefined>> | undefined): AdapterCheck {
  const base = { id: "proxy", label: "Not a proxy" } as const;
  if (!code || code === "0x") return { ...base, status: "fail", reason: "There is no contract at this address." };
  const stub = forwardingStub(code);
  if (stub === "eip-1167") return { ...base, status: "fail", reason: "It is an EIP-1167 minimal proxy that forwards every call." };
  if (stub === "eip-7702") return { ...base, status: "fail", reason: "It is an account that delegates to other code." };
  if (!slots) return { ...base, status: "not-run", reason: "Could not read its storage slots. Try again in a moment." };
  const set = (Object.keys(PROXY_SLOTS) as ProxySlot[]).filter((slot) => {
    const word = slots[slot];
    return word !== undefined && BigInt(word === "0x" ? 0 : word) !== 0n;
  });
  if (set.length) return { ...base, status: "fail", reason: `It stores ${set.map((slot) => SLOT_TEXT[slot]).join(" and ")}.` };
  const { forbidden } = scanOpcodes(code);
  if (forbidden.length) {
    const names = [...new Set(forbidden.map((f) => f.name))];
    return { ...base, status: "fail", reason: `Its code uses ${names.join(" and ")}, first at byte ${forbidden[0]!.offset}.` };
  }
  return { ...base, status: "pass", reason: "No proxy slots, no forwarding code, and no DELEGATECALL, CALLCODE or SELFDESTRUCT." };
}

function abiFunctionNames(abi: readonly unknown[] | undefined): string[] {
  if (!abi) return [];
  return abi.flatMap((item) =>
    item && typeof item === "object" && (item as { type?: unknown }).type === "function" &&
      typeof (item as { name?: unknown }).name === "string"
      ? [(item as { name: string }).name]
      : [],
  );
}

/**
 * Check d, a heuristic: no owner, upgrade, setter or pause functions. It reads the selectors in the dispatcher and, when
 * Sourcify has the source, the verified function names. A control function under another name can still slip by.
 */
export function checkOwnerFunctions(code: Hex | undefined, abi?: readonly unknown[]): AdapterCheck {
  const base = { id: "owner-functions", label: "No owner controls", heuristic: true } as const;
  if (!code || code === "0x") return { ...base, status: "fail", reason: "There is no contract at this address." };
  const { selectors } = scanOpcodes(code);
  const found = new Set<string>();
  for (const selector of selectors) {
    const name = OWNER_SELECTORS.get(selector);
    if (name) found.add(name);
  }
  for (const name of abiFunctionNames(abi)) if (OWNER_NAME.test(name)) found.add(name);
  if (found.size) {
    return { ...base, status: "fail", reason: `It has functions that give someone control: ${[...found].sort().join(", ")}.` };
  }
  return {
    ...base,
    status: "pass",
    reason: abi
      ? "No owner, upgrade, setter or pause functions in its function list or verified source."
      : "No owner, upgrade or pause functions in its function list.",
  };
}

/** Check e: the dispatcher matches the exact ISwapAdapter.swap selector. */
export function checkSwapSelector(code: Hex | undefined): AdapterCheck {
  const base = { id: "swap-selector", label: "Has the swap function" } as const;
  if (!code || code === "0x") return { ...base, status: "fail", reason: "There is no contract at this address." };
  return scanOpcodes(code).selectors.has(SWAP_SELECTOR)
    ? { ...base, status: "pass", reason: "It has the exact ISwapAdapter swap function." }
    : { ...base, status: "fail", reason: "It does not have the exact ISwapAdapter swap function." };
}

/**
 * Check f: a simulated swap through a vault-shaped call. It is not built yet, so it always reports not-run and never
 * counts toward the tier. The vault still checks every trade's output on-chain.
 */
export function checkTradeTest(chainId: number): AdapterCheck {
  const base = { id: "trade-test", label: "Trade test" } as const;
  return chainId === 84532
    ? { ...base, status: "not-run", reason: "The browser trade test is not built yet. Your vault still checks the output of every trade." }
    : { ...base, status: "not-run", reason: "This network has no browser trade test. Your vault still checks the output of every trade." };
}

/** Whether the signed manifest lists this adapter as reviewed by Frog Farm on this chain. */
export function inSignedManifest(chainId: number, adapter: Address): boolean {
  const chain = manifest.chains[String(chainId) as keyof typeof manifest.chains];
  if (!chain || !("adapters" in chain)) return false;
  return chain.adapters.some((item) => item.tier === 0 && same(item.address, adapter));
}

const GATING: readonly AdapterCheckId[] = ["code", "source", "proxy", "owner-functions", "swap-selector"];

/**
 * The tier follows from the checks. A manifest adapter still needs its code to match; the other checks are shown for
 * reference because Frog Farm reviewed it by hand. Check f never counts.
 */
export function adapterTier(checks: readonly AdapterCheck[], inManifest: boolean): AdapterTier {
  const code = checks.find((check) => check.id === "code");
  if (inManifest) return code?.status === "pass" ? "reviewed" : code?.status === "fail" ? "blocked" : "incomplete";
  const gating = GATING.map((id) => checks.find((check) => check.id === id));
  if (gating.some((check) => check?.status === "fail")) return "blocked";
  if (gating.every((check) => check?.status === "pass")) return "checks-passed";
  return "incomplete";
}

// ---------------------------------------------------------------------------------------------------------------------
// Live reads
// ---------------------------------------------------------------------------------------------------------------------

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Reads Sourcify's v2 contract lookup. 404 means not verified; any other failure is unavailable, never a pass. */
export async function lookupSourcify(
  chainId: number,
  adapter: Address,
  options: { fetchImpl?: FetchLike; signal?: AbortSignal } = {},
): Promise<SourcifyLookup> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(SOURCIFY_TIMEOUT_MS)])
    : AbortSignal.timeout(SOURCIFY_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${SOURCIFY_API}/v2/contract/${chainId}/${adapter}?fields=abi`, {
      method: "GET",
      signal,
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { Accept: "application/json" },
    });
    if (response.status === 404) return { status: "none" };
    if (!response.ok) return { status: "unavailable" };
    const text = await response.text();
    if (text.length > SOURCIFY_MAX_BYTES) return { status: "unavailable" };
    const body = JSON.parse(text) as { match?: unknown; runtimeMatch?: unknown; address?: unknown; chainId?: unknown; abi?: unknown };
    if (typeof body.address === "string" && !same(body.address, adapter)) return { status: "unavailable" };
    if (body.chainId !== undefined && String(body.chainId) !== String(chainId)) return { status: "unavailable" };
    const abi = Array.isArray(body.abi) ? (body.abi as unknown[]) : undefined;
    const match = body.runtimeMatch ?? body.match;
    if (match === "exact_match" || match === "perfect") return { status: "full", abi };
    if (match === "match" || match === "partial") return { status: "partial", abi };
    return { status: "none" };
  } catch {
    if (options.signal?.aborted) throw options.signal.reason;
    return { status: "unavailable" };
  }
}

export interface RunAdapterChecksInput {
  client: Pick<PublicClient, "getCode" | "getStorageAt">;
  chainId: number;
  adapter: Address;
  codehash: Hex;
  blockNumber?: bigint;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
}

/** Runs checks a to f against the chain and Sourcify, then derives the tier. */
export async function runAdapterChecks(input: RunAdapterChecksInput): Promise<AdapterCheckReport> {
  const { client, chainId, adapter, codehash, blockNumber, signal } = input;
  if (!isAddress(adapter, { strict: false })) throw new Error("Choose a valid adapter address.");
  const at = blockNumber === undefined ? {} : { blockNumber };
  const [code, slots, sourcify] = await Promise.all([
    client.getCode({ address: adapter, ...at }),
    Promise.all(
      (Object.entries(PROXY_SLOTS) as [ProxySlot, Hex][]).map(async ([name, slot]) =>
        [name, await client.getStorageAt({ address: adapter, slot, ...at })] as const),
    ).then((entries) => Object.fromEntries(entries) as Record<ProxySlot, Hex | undefined>).catch(() => undefined),
    lookupSourcify(chainId, adapter, { fetchImpl: input.fetchImpl, signal }),
  ]);
  signal?.throwIfAborted();
  const abi = sourcify.status === "full" || sourcify.status === "partial" ? sourcify.abi : undefined;
  const checks: AdapterCheck[] = [
    checkCode(code, codehash),
    checkSource(sourcify, chainId, adapter),
    checkProxy(code, slots),
    checkOwnerFunctions(code, abi),
    checkSwapSelector(code),
    checkTradeTest(chainId),
  ];
  const inManifest = inSignedManifest(chainId, adapter);
  return {
    adapter,
    chainId,
    liveCodehash: code && code !== "0x" ? keccak256(code) : undefined,
    checks,
    tier: adapterTier(checks, inManifest),
    inManifest,
  };
}

/** Unreviewed adapters are for testnets only. Mainnet ids are listed here as well as read from the chain config. */
export function unreviewedAllowed(chainId: number, testnet: boolean): boolean {
  return testnet && !MAINNET_CHAIN_IDS.includes(chainId);
}
