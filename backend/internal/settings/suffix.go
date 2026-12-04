package settings

import (
	"bytes"
	"encoding/binary"
	"errors"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/settings/jcs"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

const (
	// Magic starts every settings suffix.
	Magic = "FFS1"
	// HeaderLen is the magic plus the big-endian uint32 length.
	HeaderLen = 8
	// MaxSettingsBytes bounds the canonical JSON in a suffix.
	MaxSettingsBytes = 4096
)

// Hash is settingsHash: keccak256 of the canonical JSON bytes.
func Hash(canonical []byte) common.Hash { return crypto.Keccak256Hash(canonical) }

// Canonical parses a settings document strictly and returns its RFC 8785 form. It fails with bad-json or
// duplicate-key, and with too-large when the canonical form exceeds MaxSettingsBytes.
func Canonical(doc []byte) ([]byte, error) {
	c, err := jcs.Canonicalize(doc)
	if err != nil {
		return nil, jsonError(err)
	}
	if len(c) > MaxSettingsBytes {
		return nil, fail(CodeTooLarge, "canonical settings exceed 4096 bytes")
	}
	return c, nil
}

func jsonError(err error) error {
	if errors.Is(err, jcs.ErrDuplicateKey) {
		return fail(CodeDuplicateKey, "")
	}
	return fail(CodeBadJSON, "")
}

// EncodeSuffix returns "FFS1" || uint32 length || canonical. canonical must already be in JCS form; use Canonical.
func EncodeSuffix(canonical []byte) ([]byte, error) {
	if len(canonical) > MaxSettingsBytes {
		return nil, fail(CodeTooLarge, "")
	}
	ok, err := jcs.IsCanonical(canonical)
	if err != nil {
		return nil, jsonError(err)
	}
	if !ok {
		return nil, fail(CodeNotCanonical, "")
	}
	out := make([]byte, 0, HeaderLen+len(canonical))
	out = append(out, Magic...)
	out = binary.BigEndian.AppendUint32(out, uint32(len(canonical)))
	return append(out, canonical...), nil
}

// DecodeSuffix checks a suffix in the order of schemas/farmhands/README.md and returns its canonical JSON.
func DecodeSuffix(suffix []byte) ([]byte, error) {
	if len(suffix) < len(Magic) || string(suffix[:len(Magic)]) != Magic {
		return nil, fail(CodeBadMagic, "")
	}
	if len(suffix) < HeaderLen {
		return nil, fail(CodeTruncated, "no length")
	}
	n := binary.BigEndian.Uint32(suffix[len(Magic):HeaderLen])
	if n > MaxSettingsBytes {
		return nil, fail(CodeTooLarge, "")
	}
	body := suffix[HeaderLen:]
	switch {
	case uint64(len(body)) < uint64(n):
		return nil, fail(CodeTruncated, "payload shorter than its length")
	case uint64(len(body)) > uint64(n):
		return nil, fail(CodeTrailingBytes, "")
	}
	ok, err := jcs.IsCanonical(body)
	if err != nil {
		return nil, jsonError(err)
	}
	if !ok {
		return nil, fail(CodeNotCanonical, "")
	}
	return bytes.Clone(body), nil
}

// SplitCalldata separates a vault call's canonical ABI encoding from whatever follows it. It decodes the arguments
// with the FrogVault ABI, re-encodes them, and requires the calldata to start with exactly that encoding. The suffix
// may be empty.
func SplitCalldata(input []byte) (call, suffix []byte, err error) {
	if len(input) < 4 {
		return nil, nil, fail(CodeCalldataMalformed, "no selector")
	}
	m, err := vault.ABI.MethodById(input[:4])
	if err != nil {
		return nil, nil, fail(CodeCalldataMalformed, "unknown selector")
	}
	args, err := m.Inputs.Unpack(input[4:])
	if err != nil {
		return nil, nil, fail(CodeCalldataMalformed, "arguments do not decode")
	}
	packed, err := m.Inputs.Pack(args...)
	if err != nil {
		return nil, nil, fail(CodeCalldataMalformed, "arguments do not re-encode")
	}
	if !bytes.HasPrefix(input[4:], packed) {
		return nil, nil, fail(CodeCalldataMalformed, "non-canonical ABI encoding")
	}
	end := 4 + len(packed)
	return input[:end:end], input[end:], nil
}

// FromCalldata returns the canonical settings JSON carried by a vault call.
func FromCalldata(input []byte) ([]byte, error) {
	_, suffix, err := SplitCalldata(input)
	if err != nil {
		return nil, err
	}
	if len(suffix) == 0 {
		return nil, fail(CodeSuffixMissing, "")
	}
	return DecodeSuffix(suffix)
}

// AppendSuffix returns call || suffix for canonical settings, the bytes an owner signs.
func AppendSuffix(call, canonical []byte) ([]byte, error) {
	s, err := EncodeSuffix(canonical)
	if err != nil {
		return nil, err
	}
	return append(bytes.Clone(call), s...), nil
}

// HasMagic reports whether b contains the suffix magic anywhere. The indexer uses it to decide whether calldata that
// does not split cleanly was meant to carry settings.
func HasMagic(b []byte) bool { return bytes.Contains(b, []byte(Magic)) }
