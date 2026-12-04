package byo

import (
	"errors"
	"fmt"
)

// Rejection codes. The browser (lib/byo) uses the same codes for the same cases in schemas/byo/vectors.json.
const (
	CodeMalformed              = "malformed"
	CodeChainMismatch          = "chain-mismatch"
	CodeBadSignature           = "bad-signature"
	CodeSignerMismatch         = "signer-mismatch"
	CodeOperatorEqualsReporter = "operator-equals-reporter"
	CodeNonzeroPlaybook        = "nonzero-playbook"
	CodeBadExpiry              = "bad-expiry"
	CodeExpired                = "expired"
	CodeClockSkew              = "clock-skew"
	CodeUnknownKind            = "unknown-kind"
	CodePayloadHashMismatch    = "payload-hash-mismatch"
	CodePayloadInvalid         = "payload-invalid"
	CodePayloadTooLarge        = "payload-too-large"
	CodeTextInvalid            = "text-invalid"
	CodeReporterNotAuthorized  = "reporter-not-authorized"
)

// Error is a rejection with a code. Detail is a fixed description that never quotes bundle content.
type Error struct {
	Code   string
	Detail string
}

func (e *Error) Error() string { return "byo: " + e.Code + ": " + e.Detail }

// CodeOf returns the rejection code of err, or "" when err is not an *Error.
func CodeOf(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

func reject(code, format string, args ...any) error {
	return &Error{Code: code, Detail: fmt.Sprintf(format, args...)}
}

func malformed(format string, args ...any) error { return reject(CodeMalformed, format, args...) }
