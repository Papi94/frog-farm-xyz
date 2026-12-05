import {
  hashTypedData, recoverAddress, zeroAddress, zeroHash, type Address, type Hex, type TypedData,
} from "viem";
import spec from "../../../../../schemas/byo/eip712-byo.json";
import { decimal, isAuthorizationRequest, same } from "../reports/envelopes";
import { verifyAuthorization } from "../reports/verify";
import {
  ByoError, decodePairingBundle, decodeProposalRequest, isBytes32, isProposalKind, verifyPayload, wireAddress,
} from "./bundle";
import { fingerprintOf } from "./fingerprint";

const curveOrder = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const reservedNames = /weathervane|trenchdigger|bluechip|newsgate|balancer|frogfarm|farmhand/;

function header({ schemaVersion, chainId }: { schemaVersion: string; chainId: number }, expected: number) {
  if (schemaVersion !== "1") throw new ByoError("malformed");
  if (chainId !== expected) throw new ByoError("chain-mismatch");
}

function uint64(value: string): bigint {
  if (!decimal(value, 64, false)) throw new ByoError("malformed");
  return BigInt(value);
}

function bytes32(value: string): Hex {
  if (!isBytes32(value)) throw new ByoError("malformed");
  return value;
}

function signature(value: string): Hex {
  if (value.length !== 132 || !/^0x[0-9a-f]{130}$/.test(value)) throw new ByoError("malformed");
  return value as Hex;
}

async function recoverAs(digest: Hex, sig: Hex, address: Address) {
  const v = sig.slice(-2);
  const r = BigInt("0x" + sig.slice(2, 66));
  const s = BigInt("0x" + sig.slice(66, 130));
  if ((v !== "1b" && v !== "1c") || r === 0n || r >= curveOrder || s === 0n || s > curveOrder / 2n) {
    throw new ByoError("bad-signature");
  }
  let signer: Address;
  try {
    signer = await recoverAddress({ hash: digest, signature: sig });
  } catch {
    throw new ByoError("bad-signature");
  }
  if (!same(signer, address)) throw new ByoError("signer-mismatch");
}

function identity(raw: Record<string, string>) {
  return {
    vault: wireAddress(raw.vault), operator: wireAddress(raw.operator),
    issuedAt: uint64(raw.issuedAt), expiresAt: uint64(raw.expiresAt), playbookHash: bytes32(raw.playbookHash),
  };
}

function signedRules(message: ReturnType<typeof identity>, maxLifetime: bigint, nonce?: bigint) {
  if (message.playbookHash !== zeroHash) throw new ByoError("nonzero-playbook");
  if (nonce === 0n) throw new ByoError("malformed");
  if (message.expiresAt <= message.issuedAt || message.expiresAt - message.issuedAt > maxLifetime) {
    throw new ByoError("bad-expiry");
  }
}

export function checkLinkTime(message: { issuedAt: bigint; expiresAt: bigint }, now: bigint) {
  if (message.issuedAt > now + 300n) throw new ByoError("clock-skew");
  if (now > message.expiresAt) throw new ByoError("expired");
}

export function byoTypedData<T extends { vault: Address }>(
  primaryType: "AgentPairing" | "AgentProposal", chainId: number, message: T,
) {
  const { name, version } = spec.domains[primaryType];
  const types: TypedData = spec.types;
  return { domain: { name, version, chainId, verifyingContract: message.vault }, types, primaryType, message };
}

function finePrint(agentName?: string, planNote?: string) {
  if (agentName && (!/^[A-Za-z0-9][A-Za-z0-9 '.-]{0,23}$/.test(agentName) || agentName.includes("\n") ||
      reservedNames.test(agentName.toLowerCase().replace(/[^a-z0-9]/g, "")))) {
    throw new ByoError("text-invalid");
  }
  // Go's unicode.IsPrint covers letters, marks, numbers, punctuation, symbols and ASCII space.
  if (planNote && ([...planNote].length > 280 || /[^\p{L}\p{M}\p{N}\p{P}\p{S} ]|[<>]/u.test(planNote) ||
      /:\/\/|www\.|http|mailto:|javascript:/i.test(planNote))) throw new ByoError("text-invalid");
  return { agentName, planNote };
}

export async function verifyPairingBundle(bytes: Uint8Array, chainId: number) {
  const bundle = decodePairingBundle(bytes);
  header(bundle, chainId);
  const raw = bundle.pairing;
  const pairing = { ...identity(raw), reporter: wireAddress(raw.reporter), initialProposalHash: bytes32(raw.initialProposalHash) };
  const operatorSig = signature(bundle.operatorSignature);
  const reporterSig = signature(bundle.reporterSignature);
  if (pairing.operator === pairing.reporter) throw new ByoError("operator-equals-reporter");
  if ([pairing.vault, pairing.operator, pairing.reporter].includes(zeroAddress)) throw new ByoError("malformed");
  signedRules(pairing, 24n * 3600n);
  if (!bundle.initialProposalBase64 && pairing.initialProposalHash !== zeroHash) throw new ByoError("payload-hash-mismatch");
  const initial = bundle.initialProposalBase64
    ? verifyPayload(bundle.initialProposalBase64, pairing.initialProposalHash, "permit.grant") : undefined;
  const notes = finePrint(bundle.agentName, bundle.planNote);
  const typed = byoTypedData("AgentPairing", chainId, pairing);
  const digest = hashTypedData(typed);
  await recoverAs(digest, operatorSig, pairing.operator);
  await recoverAs(digest, reporterSig, pairing.reporter);
  return { chainId, pairing, typed, digest, initial, finePrint: notes,
    fingerprint: fingerprintOf(chainId, pairing.vault, pairing.operator, pairing.reporter) };
}

/**
 * Verify the signed AgentProposal envelope for any kind: header, EIP-712 signature, payload hash and, for a reporter,
 * the operator's authorization. `affectedGrants` names the grants a reporter may touch; it must be its own grant.
 */
export async function verifyProposalEnvelope<K extends string, P>(
  bytes: Uint8Array,
  chainId: number,
  acceptKind: (kind: string) => kind is K,
  parsePayload: (encoded: string, hash: Hex, kind: K) => { payload: P; payloadBytes: Uint8Array },
  affectedGrants: (payload: P) => readonly bigint[],
  /** Extra rules for this kind on the unsigned envelope, run at the kind step before any signature work. */
  kindRule?: (proposal: { operator: Address; proposer: Address }) => void,
) {
  const bundle = decodeProposalRequest(bytes);
  header(bundle, chainId);
  const raw = bundle.proposal;
  const base = { ...identity(raw), proposer: wireAddress(raw.proposer), nonce: uint64(raw.nonce),
    basedOnBlock: uint64(raw.basedOnBlock) };
  const hashes = { payloadHash: bytes32(raw.payloadHash), stateHash: bytes32(raw.stateHash) };
  const sig = signature(bundle.signature);
  if ([base.vault, base.operator, base.proposer].includes(zeroAddress)) throw new ByoError("malformed");
  const kind = raw.kind;
  if (!acceptKind(kind)) throw new ByoError("unknown-kind");
  kindRule?.(base);
  const proposal = { ...base, kind, ...hashes };
  signedRules(proposal, 72n * 3600n, proposal.nonce);
  const parsed = parsePayload(bundle.payloadBase64, proposal.payloadHash, kind);
  const typed = byoTypedData("AgentProposal", chainId, proposal);
  const digest = hashTypedData(typed);
  await recoverAs(digest, sig, proposal.proposer);
  const verified = { chainId, proposal, typed, digest, ...parsed };
  if (proposal.proposer === proposal.operator) {
    if (bundle.authorization !== undefined) throw new ByoError("malformed");
    return { ...verified, authorization: undefined, authorizationDigest: undefined };
  }
  const auth = bundle.authorization;
  if (!isAuthorizationRequest(auth)) throw new ByoError("reporter-not-authorized");
  const { authorization } = auth;
  const proof = await verifyAuthorization(auth, proposal.operator);
  if (proof.code || auth.chainId !== chainId ||
      !same(authorization.vault, proposal.vault) || !same(authorization.operator, proposal.operator) ||
      !same(authorization.reporter, proposal.proposer) || proposal.issuedAt > BigInt(authorization.expiresAt)) {
    throw new ByoError("reporter-not-authorized");
  }
  const authorizedGrant = BigInt(authorization.grantId);
  if (affectedGrants(parsed.payload).some((id) => id !== authorizedGrant)) {
    throw new ByoError("reporter-not-authorized");
  }
  return { ...verified, authorization: auth, authorizationDigest: proof.proof?.digest };
}

export async function verifyProposalRequest(bytes: Uint8Array, chainId: number) {
  return verifyProposalEnvelope(bytes, chainId, isProposalKind, verifyPayload, (payload) =>
    payload.kind === "permit.change" ? payload.replaceGrantIds : payload.kind === "permit.revoke" ? payload.grantIds : []);
}

export type VerifiedPairing = Awaited<ReturnType<typeof verifyPairingBundle>>;
export type VerifiedProposal = Awaited<ReturnType<typeof verifyProposalRequest>>;
