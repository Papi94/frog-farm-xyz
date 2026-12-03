package reporter

// Authorization rejection codes the reporter classifies by name. The indexer defines them in
// schemas/reports/envelopes/authorization-response.v1.schema.json; backend/internal/report returns the signature and
// format ones, and the indexer adds the chain-dependent ones.
const (
	codeMalformed            = "malformed"
	codeUnsupportedChain     = "unsupported-chain"
	codeUnknownVault         = "unknown-vault"
	codeBadSignature         = "bad-signature"
	codeSignerMismatch       = "signer-mismatch"
	codeOperatorMismatch     = "operator-mismatch"
	codeStaleNonce           = "stale-nonce"
	codeAuthorizationExpired = "authorization-expired"
	codePayloadTooLarge      = "payload-too-large"
)

// Answer is what an authorization ingest outcome means for the signed authorization or revocation that was sent.
type Answer int

const (
	// AnswerAccepted: the indexer stored it, or already held it (duplicate).
	AnswerAccepted Answer = iota
	// AnswerNone: nothing settled it yet. The request timed out, the indexer was unreachable, answered 5xx or retry,
	// or rejected it with unknown-vault because it has not followed the chain up to the vault's creation yet (a new
	// or rebuilt indexer catching up). The same bytes are submitted again later.
	AnswerNone
	// AnswerFinal: the indexer checked the signed content and will never store these bytes, and a new signature with
	// other content fixes it: stale-nonce (a higher nonce), operator-mismatch or signer-mismatch (the grant's operator
	// key, and the right chain, vault, and grant), bad-signature (a fresh signature), or authorization-expired (a later
	// expiry). The same bytes are not retried during a run.
	AnswerFinal
	// AnswerMisconfigured: the request was refused for a reason a new signature cannot fix, because a re-signed
	// request would be refused the same way; the owner must fix the configuration instead. It covers a 4xx without a
	// valid indexer body (a wrong INDEXER_INGEST_URL path, a proxy, or another service answering), unsupported-chain
	// (an indexer for another chain), malformed and payload-too-large (the envelope and its size come from the
	// farmhand's encoder, not the signature, and the farmhand's own decoder accepted the file, so the request was
	// altered on the way or the indexer runs another envelope version), and any code the authorization endpoint does
	// not define. The same bytes are submitted again later, so they go through once the configuration is fixed.
	AnswerMisconfigured
)

// ClassifyAuthorization classifies the outcome of posting an authorization or revocation. Every code the
// authorization response schema allows with status rejected is listed explicitly. Anything else, including a code
// this version does not know, is AnswerMisconfigured: the request is kept and retried, logged at error level for a
// revocation, and the owner is never told to sign a new one.
func ClassifyAuthorization(o Outcome) Answer {
	switch o.Status {
	case StatusAccepted:
		return AnswerAccepted
	case StatusRejected:
	default:
		return AnswerNone
	}
	if o.Problem != "" {
		// A 4xx without a valid indexer body: whatever answered is not the indexer's ingest endpoint.
		return AnswerMisconfigured
	}
	switch o.Code {
	case codeStaleNonce, codeOperatorMismatch, codeSignerMismatch, codeBadSignature, codeAuthorizationExpired:
		return AnswerFinal
	case codeUnknownVault:
		return AnswerNone
	case codeUnsupportedChain, codeMalformed, codePayloadTooLarge:
		return AnswerMisconfigured
	default:
		// Conservative: the request is kept and retried, and nothing tells the owner to sign again.
		return AnswerMisconfigured
	}
}
