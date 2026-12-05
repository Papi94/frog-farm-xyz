import { keccak256, type Address } from "viem";
import { same } from "../reports/envelopes";
import { decodePayloadBytes } from "../reports/payload";
import { ADAPTER_ENABLE_KIND, parseAdapterEnablePayload } from "./adapterProposal";
import { decodeProposalRequest, type ProposalRequestWire } from "./bundle";

/**
 * Signed adapter.enable requests the owner already opened in this browser, kept per chain and vault.
 *
 * On a chain with no BYO ingest (Base Sepolia today), the agent's adapter request arrives only as a deep link, so the
 * indexer feed never holds it. A later permission request for that adapter still needs the agent's signed route bytes
 * and codehash as evidence. This store keeps the request the owner reviewed so the grant review can use it.
 *
 * Every read and every write enforces the request's bindings: the request's chain, the signed vault in the envelope
 * and in the payload, the payload hash, the expiry, and the adapter when the caller names one. The grant review then
 * re-verifies the EIP-712 signature (operator-only) and checks the live code against the signed codehash, exactly as for
 * a request from the indexer feed. Storage is only a source; an entry that fails any binding is no evidence.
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

export interface EvidenceScope {
  chainId: number;
  vault: Address;
  /** Unix seconds. An entry whose signed expiry has passed is dropped. */
  nowSeconds: bigint;
  /** When set, only requests for this adapter count. */
  adapter?: Address;
}

/**
 * Whether a request is bound to this chain, vault and adapter, unexpired, and carries the payload its envelope signed.
 * The signature itself is checked by the grant review.
 */
export function adapterRequestBound(wire: ProposalRequestWire, scope: EvidenceScope): boolean {
  try {
    const { proposal } = wire;
    if (wire.chainId !== scope.chainId || !same(proposal.vault, scope.vault)) return false;
    if (!/^(0|[1-9][0-9]{0,19})$/.test(proposal.expiresAt) || BigInt(proposal.expiresAt) < scope.nowSeconds) return false;
    const bytes = decodePayloadBytes(wire.payloadBase64);
    if (typeof bytes === "string" || keccak256(bytes) !== proposal.payloadHash) return false;
    // Parsing enforces the payload's chainId equals this chain; the vault and adapter are compared here.
    const payload = parseAdapterEnablePayload(bytes, scope.chainId);
    if (!same(payload.vault, scope.vault)) return false;
    return scope.adapter === undefined || same(payload.adapter, scope.adapter);
  } catch {
    return false;
  }
}

/** Stored requests bound to this scope. Malformed or unbound entries read as absent, never as an error. */
export function readStoredAdapterRequests(storage: Pick<Storage, "getItem"> | undefined, scope: EvidenceScope): ProposalRequestWire[] {
  try {
    const raw = storage?.getItem(adapterEvidenceKey(scope.chainId, scope.vault));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isWire).filter((wire) => adapterRequestBound(wire, scope)) : [];
  } catch {
    return [];
  }
}

/**
 * Keeps a signed adapter.enable request the browser verified, if it is bound to this scope. Keeps the newest
 * `MAX_STORED` distinct requests, by signature, and drops entries that no longer bind, such as expired ones.
 */
export function storeAdapterRequest(
  storage: Pick<Storage, "getItem" | "setItem"> | undefined, scope: EvidenceScope, request: ProposalRequestWire,
): void {
  if (!storage || !isWire(request) || !adapterRequestBound(request, { ...scope, adapter: undefined })) return;
  try {
    if (JSON.stringify(request).length > MAX_ENTRY_CHARS) return;
    const kept = readStoredAdapterRequests(storage, { ...scope, adapter: undefined })
      .filter((wire) => wire.signature !== request.signature);
    storage.setItem(adapterEvidenceKey(scope.chainId, scope.vault), JSON.stringify([request, ...kept].slice(0, MAX_STORED)));
  } catch {
    // Storage full or blocked: the feed stays the only evidence source.
  }
}

/** Stores the exact request bytes of an adapter.enable link the browser verified. Decoding stays in lib/byo. */
export function storeVerifiedAdapterLink(
  storage: Pick<Storage, "getItem" | "setItem"> | undefined, scope: EvidenceScope, bytes: Uint8Array,
): void {
  try {
    storeAdapterRequest(storage, scope, decodeProposalRequest(bytes) as unknown as ProposalRequestWire);
  } catch {
    // Not a well-formed request: nothing to keep.
  }
}
