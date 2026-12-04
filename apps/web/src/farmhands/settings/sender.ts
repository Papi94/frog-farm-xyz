import type { Address } from "viem";
import { object } from "@/lib/reports/json";

const HEDERA_MIRROR_URLS = {
  295: "https://mainnet-public.mirrornode.hedera.com",
  296: "https://testnet.mirrornode.hedera.com",
} as const;
const LONG_ZERO_ADDRESS = /^0x0{24}([0-9a-f]{16})$/i;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const MAX_MIRROR_BYTES = 256 * 1024;
export const MIRROR_TIMEOUT_MS = 10_000;

export type SettingsSenderVerdict = "owner" | "not-owner" | "retry";
type MirrorAlias = Address | null | "retry";

async function readMirrorAlias(origin: string, account: string, signal: AbortSignal): Promise<MirrorAlias> {
  let body = "";
  try {
    const url = new URL(`/api/v1/accounts/${account}`, origin);
    const response = await fetch(url, {
      method: "GET", signal: AbortSignal.any([signal, AbortSignal.timeout(MIRROR_TIMEOUT_MS)]),
      redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      return response.status === 429 || response.status >= 500 ? "retry" : null;
    }
    if (!response.body) return null;
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_MIRROR_BYTES) return null;
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  } catch {
    return "retry";
  }

  try {
    const result: unknown = JSON.parse(body);
    if (!object(result) || result.account !== account || typeof result.evm_address !== "string" ||
      result.evm_address.length !== 42 || !EVM_ADDRESS.test(result.evm_address)) return null;
    return result.evm_address.toLowerCase() as Address;
  } catch {
    return null;
  }
}

export function settingsOwnerMatcher(
  { id, mirrorUrl }: { id: number; mirrorUrl?: string }, signal: AbortSignal, aliases = new Map<string, Address>(),
) {
  const origin = id === 295 || id === 296 ? mirrorUrl || HEDERA_MIRROR_URLS[id] : undefined;
  const pending = new Map<string, Promise<MirrorAlias>>();

  async function match(sender: Address, owner: Address): Promise<SettingsSenderVerdict> {
    const ownerAddress = owner.toLowerCase();
    if (sender.toLowerCase() === ownerAddress) return "owner";
    if (!origin || sender.length !== 42) return "not-owner";
    const longZero = LONG_ZERO_ADDRESS.exec(sender);
    if (!longZero) return "not-owner";
    const number = BigInt(`0x${longZero[1]}`);
    if (number === 0n) return "not-owner";

    const account = `0.0.${number}`;
    const key = `${origin}/${account}`;
    const known = aliases.get(key);
    if (known) return known === ownerAddress ? "owner" : "not-owner";
    let lookup = pending.get(key);
    if (!lookup) {
      lookup = readMirrorAlias(origin, account, signal).finally(() => pending.delete(key));
      pending.set(key, lookup);
    }
    const alias = await lookup;
    if (alias === "retry") return alias;
    if (alias) aliases.set(key, alias);
    return alias === ownerAddress ? "owner" : "not-owner";
  }

  return { match, hasPending: () => pending.size > 0 };
}
