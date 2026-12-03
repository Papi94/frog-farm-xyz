package report

import "errors"

// Rejection codes. They match the code enums in schemas/reports/envelopes/*-response.v1.schema.json. The indexer
// adds the chain-dependent codes (unknown-vault, operator-mismatch, grant-revoked, stale-nonce, clock-skew,
// sequence-not-increasing, rate-limited, unavailable) itself.
const (
	CodeMalformed             = "malformed"
	CodeBadSignature          = "bad-signature"
	CodeSignerMismatch        = "signer-mismatch"
	CodeReporterNotAuthorized = "reporter-not-authorized"
	CodeAuthorizationExpired  = "authorization-expired"
	CodePayloadHashMismatch   = "payload-hash-mismatch"
	CodePayloadInvalid        = "payload-invalid"
	CodePayloadTooLarge       = "payload-too-large"
)

// Error is a rejection with a response code. Detail is a fixed description that never quotes request content.
type Error struct {
	Code   string
	Detail string
}

func (e *Error) Error() string { return "report: " + e.Code + ": " + e.Detail }

// CodeOf returns the rejection code of err, or "" when err is not an *Error.
func CodeOf(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}
