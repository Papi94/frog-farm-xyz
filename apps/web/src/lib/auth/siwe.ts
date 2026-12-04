import { getAddress, type Address } from "viem";

/**
 * EIP-4361 (Sign-In with Ethereum) messages for wallet sign-in. The indexer parses these strictly and accepts exactly
 * one text per message, so this builder must match backend/internal/indexer/auth byte for byte; the shared vectors in
 * schemas/auth/siwe-vectors.json pin both sides.
 */
export type SiweFields = {
  /** Only for http origins (localhost). EIP-4361 reads a missing scheme as https. */
  scheme?: "http";
  domain: string;
  address: Address;
  statement: string;
  uri: string;
  chainId: number;
  nonce: string;
  issuedAt: string;
  expirationTime: string;
};

// RFC 3986 reserved and unreserved characters and the space: EIP-4361's statement alphabet.
const statementChars = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;= ]+$/;
const authorityChars = /^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/;
const nonceChars = /^[A-Za-z0-9]{8,64}$/;
const dateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** Render the EIP-4361 message. Throws on a field the indexer would refuse, before the wallet is asked to sign. */
export function buildSiweMessage(fields: SiweFields): string {
  const { scheme, domain, statement, uri, chainId, nonce, issuedAt, expirationTime } = fields;
  if (!authorityChars.test(domain)) throw new Error("Sign-in domain is not a host[:port].");
  if (!statementChars.test(statement)) throw new Error("Sign-in statement has characters EIP-4361 does not allow.");
  if (!/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(uri)) throw new Error("Sign-in URI is not absolute.");
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error("Sign-in chain ID is invalid.");
  if (!nonceChars.test(nonce)) throw new Error("Sign-in nonce is invalid.");
  if (!dateTime.test(issuedAt) || !dateTime.test(expirationTime)) throw new Error("Sign-in timestamps are not RFC 3339.");
  const address = getAddress(fields.address); // EIP-55 checksum, which the indexer requires
  return [
    `${scheme ? `${scheme}://` : ""}${domain} wants you to sign in with your Ethereum account:`,
    address,
    "",
    statement,
    "",
    `URI: ${uri}`,
    "Version: 1",
    `Chain ID: ${chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${expirationTime}`,
  ].join("\n");
}

/** What GET /v1/auth/nonce returns: the values to sign, from the indexer's clock. */
export type NonceGrant = {
  nonce: string;
  chainId: number;
  issuedAt: string;
  expirationTime: string;
  nonceExpiresAt: string;
  statement: string;
};

/** Build the message for the page at appOrigin. The indexer binds domain and URI to the request's Origin. */
export function siweMessageFor(appOrigin: string, address: Address, grant: NonceGrant): string {
  const origin = new URL(appOrigin);
  if (origin.protocol !== "https:" && origin.protocol !== "http:") throw new Error("Sign-in needs an http(s) page.");
  return buildSiweMessage({
    scheme: origin.protocol === "http:" ? "http" : undefined,
    domain: origin.host,
    address,
    statement: grant.statement,
    uri: `${origin.origin}/`,
    chainId: grant.chainId,
    nonce: grant.nonce,
    issuedAt: grant.issuedAt,
    expirationTime: grant.expirationTime,
  });
}
