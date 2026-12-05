import type { Address } from "viem";
import { ADAPTER_ENABLE_KIND } from "./adapterProposal";
import { decodeProposalRequest, type ProposalRequestWire } from "./bundle";

/**
 * Signed adapter.enable requests the owner already opened in this browser, kept per chain and vault.
 *
 * On a chain with no BYO ingest (Base Sepolia today), the agent's adapter request arrives only as a deep link, so the
 * indexer feed never holds it. A later permission request for that adapter still needs the agent's signed route bytes
 * and codehash as evidence. This store keeps the request the owner reviewed so the grant review can use it.
 *
 * It is only a source: every stored request is re-verified in full (EIP-712 signature, payload hash, operator-only)
 * before it counts, exactly like a request from the feed. A tampered entry is simply no evidence.
 */

const MAX_STORED = 8;
const MAX_ENTRY_CHARS = 32_768;

export function adapterEvidenceKey(chainId: number, vault: Address): string {
  return `frogfarm:byo-adapter-requests:${chainId}:${vault.toLowerCase()}`;
}

function isWire(value: unknown): value is ProposalRequestWire {
  if (!value || typeof value !== "object") return false;
  const wire = value as Partial<ProposalRequestWire>;
  return wire.schemaVersion === "1" && typeof wire.chainId === "number" && typeof wire.signature === "string" &&
    typeof wire.payloadBase64 === "string" && Boolean(wire.proposal) && wire.proposal?.kind === ADAPTER_ENABLE_KIND;
}

/** Stored requests for this chain and vault. Malformed storage reads as empty, never as an error. */
export function readStoredAdapterRequests(storage: Pick<Storage, "getItem"> | undefined, chainId: number, vault: Address): ProposalRequestWire[] {
  try {
    const raw = storage?.getItem(adapterEvidenceKey(chainId, vault));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isWire).filter((wire) => wire.chainId === chainId) : [];
  } catch {
    return [];
  }
}

/**
 * Keeps a signed adapter.enable request the browser verified. Call it only after verification passed. Keeps the newest
 * `MAX_STORED` distinct requests, by signature.
 */
export function storeAdapterRequest(
  storage: Pick<Storage, "getItem" | "setItem"> | undefined, chainId: number, vault: Address, request: ProposalRequestWire,
): void {
  if (!storage || !isWire(request) || request.chainId !== chainId) return;
  try {
    if (JSON.stringify(request).length > MAX_ENTRY_CHARS) return;
    const kept = readStoredAdapterRequests(storage, chainId, vault).filter((wire) => wire.signature !== request.signature);
    storage.setItem(adapterEvidenceKey(chainId, vault), JSON.stringify([request, ...kept].slice(0, MAX_STORED)));
  } catch {
    // Storage full or blocked: the feed stays the only evidence source.
  }
}

/** Stores the exact request bytes of an adapter.enable link the browser verified. Decoding stays in lib/byo. */
export function storeVerifiedAdapterLink(
  storage: Pick<Storage, "getItem" | "setItem"> | undefined, chainId: number, vault: Address, bytes: Uint8Array,
): void {
  try {
    storeAdapterRequest(storage, chainId, vault, decodeProposalRequest(bytes) as unknown as ProposalRequestWire);
  } catch {
    // Not a well-formed request: nothing to keep.
  }
}
