package report

import (
	"bytes"
	"unicode/utf8"
)

// CheckPayload applies the byte-level payload rules shared by signer and indexer: 2 to MaxPayloadBytes bytes of
// valid UTF-8 without a byte order mark, holding exactly one JSON object with no repeated member name at any depth.
// Repeated names are rejected because JSON parsers disagree on which value wins. The kind's JSON Schema
// (schemas/reports/payloads) is checked separately.
func CheckPayload(b []byte) error {
	if len(b) > MaxPayloadBytes {
		return &Error{Code: CodePayloadTooLarge, Detail: "payload exceeds the size limit"}
	}
	if len(b) < MinPayloadBytes || !utf8.Valid(b) || bytes.HasPrefix(b, []byte("\xef\xbb\xbf")) {
		return &Error{Code: CodePayloadInvalid, Detail: "payload must be UTF-8 JSON without a byte order mark"}
	}
	if t := bytes.TrimLeft(b, " \t\r\n"); len(t) == 0 || t[0] != '{' {
		return &Error{Code: CodePayloadInvalid, Detail: "payload must be a JSON object"}
	}
	if err := walkJSON(b, nil); err != nil {
		return &Error{Code: CodePayloadInvalid, Detail: "payload is not a single JSON object with unique member names"}
	}
	return nil
}
