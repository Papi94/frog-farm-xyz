package byo

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"strings"

	"github.com/ethereum/go-ethereum/common"
)

// decodeStrict decodes one JSON object into v. It rejects repeated member names at any depth, member names outside
// allowed (exact case; encoding/json alone would match names case-insensitively), and unknown members, and then
// checks that every path in required is present.
func decodeStrict(b []byte, allowed map[string]bool, required [][]string, v any) error {
	if len(b) > MaxBundleBytes {
		return reject(CodePayloadTooLarge, "bundle is too large")
	}
	if err := walkJSON(b, allowed); err != nil {
		return malformed("%s", err.Error())
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return malformed("bundle does not match its schema")
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(b, &top); err != nil {
		return malformed("bundle must be a JSON object")
	}
	for _, path := range required {
		m := top
		for i, k := range path {
			raw, ok := m[k]
			if !ok || string(raw) == "null" {
				return malformed("bundle is missing a required member")
			}
			if i < len(path)-1 {
				m = nil
				if err := json.Unmarshal(raw, &m); err != nil {
					return malformed("bundle member must be a JSON object")
				}
			}
		}
	}
	return nil
}

func keySet(keys ...string) map[string]bool {
	m := make(map[string]bool, len(keys))
	for _, k := range keys {
		m[k] = true
	}
	return m
}

// walkJSON checks that b holds exactly one JSON object, that no object repeats a member name, and, when allowed is
// not nil, that every member name is in allowed.
func walkJSON(b []byte, allowed map[string]bool) error {
	type frame struct {
		object  bool
		wantKey bool
		keys    map[string]bool
	}
	if t := bytes.TrimLeft(b, " \t\r\n"); len(t) == 0 || t[0] != '{' {
		return errors.New("not a JSON object")
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var stack []*frame
	values := 0
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return errors.New("invalid JSON")
		}
		var top *frame
		if len(stack) > 0 {
			top = stack[len(stack)-1]
		}
		if d, ok := tok.(json.Delim); ok && (d == '}' || d == ']') {
			stack = stack[:len(stack)-1]
			if len(stack) > 0 && stack[len(stack)-1].object {
				stack[len(stack)-1].wantKey = true
			}
			continue
		}
		if top != nil && top.object && top.wantKey {
			k, _ := tok.(string)
			if top.keys[k] {
				return errors.New("repeated member name")
			}
			if allowed != nil && !allowed[k] {
				return errors.New("unknown member name")
			}
			top.keys[k] = true
			top.wantKey = false
			continue
		}
		if top == nil {
			values++
			if values > 1 {
				return errors.New("more than one JSON value")
			}
		}
		if d, ok := tok.(json.Delim); ok {
			stack = append(stack, &frame{object: d == '{', wantKey: d == '{', keys: map[string]bool{}})
			continue
		}
		if top != nil && top.object {
			top.wantKey = true
		}
	}
	return nil
}

// parseAddress accepts 0x followed by 40 hex digits, all lowercase or EIP-55 checksummed.
func parseAddress(s string) (common.Address, error) {
	if len(s) != 42 || !strings.HasPrefix(s, "0x") {
		return common.Address{}, malformed("address must be 0x followed by 40 hex digits")
	}
	b, err := hex.DecodeString(s[2:])
	if err != nil {
		return common.Address{}, malformed("address must be 0x followed by 40 hex digits")
	}
	a := common.BytesToAddress(b)
	if s != strings.ToLower(s) && s != a.Hex() {
		return common.Address{}, malformed("mixed-case address has an invalid EIP-55 checksum")
	}
	return a, nil
}

func parseUint64(s string) (uint64, error) {
	if s == "" || (len(s) > 1 && s[0] == '0') {
		return 0, malformed("integer must be a decimal string without sign or leading zeros")
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, malformed("integer must be a decimal string without sign or leading zeros")
		}
	}
	v, err := strconv.ParseUint(s, 10, 64)
	if err != nil {
		return 0, malformed("integer exceeds uint64")
	}
	return v, nil
}

func parseBytes32(s string) (common.Hash, error) {
	if len(s) != 66 || !strings.HasPrefix(s, "0x") || s != strings.ToLower(s) {
		return common.Hash{}, malformed("bytes32 must be 0x followed by 64 lowercase hex digits")
	}
	b, err := hex.DecodeString(s[2:])
	if err != nil {
		return common.Hash{}, malformed("bytes32 must be 0x followed by 64 lowercase hex digits")
	}
	return common.BytesToHash(b), nil
}

// decodePayload decodes standard padded base64 strictly and enforces the payload size limit.
func decodePayload(s string) ([]byte, error) {
	if base64.StdEncoding.DecodedLen(len(s)) > MaxPayloadBytes+2 {
		return nil, reject(CodePayloadTooLarge, "payload exceeds %d bytes", MaxPayloadBytes)
	}
	b, err := base64.StdEncoding.Strict().DecodeString(s)
	if err != nil {
		return nil, malformed("payload is not canonical standard base64")
	}
	if len(b) > MaxPayloadBytes {
		return nil, reject(CodePayloadTooLarge, "payload exceeds %d bytes", MaxPayloadBytes)
	}
	return b, nil
}

func lowerHex(b []byte) string { return "0x" + hex.EncodeToString(b) }

func addrString(a common.Address) string { return strings.ToLower(a.Hex()) }
