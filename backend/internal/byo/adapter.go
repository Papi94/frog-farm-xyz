package byo

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// Route encodings of an adapter.enable proposal.
const (
	RouteEncodingUniswapV3Path = "uniswap-v3-path"
	RouteEncodingCustom        = "custom"
)

// Limits of an adapter.enable payload, as in schemas/byo/proposal.adapter.enable.v1.schema.json.
const (
	MaxAdapterPairs        = 4
	MaxAdapterPurposeChars = 140
	MaxAdapterRouteVectors = 8
	MaxAdapterSourceURL    = 512
)

// EmptyCodeHash is keccak256 of empty code: what EXTCODEHASH would be for an account with no code if it returned a
// hash at all. An adapter.enable codehash is never this or zero.
var EmptyCodeHash = crypto.Keccak256Hash(nil)

// AdapterPair is one token pair the agent wants to trade through the adapter.
type AdapterPair struct {
	TokenIn  common.Address
	TokenOut common.Address
}

// AdapterEnable is a checked adapter.enable payload. Nothing in it is trusted: the browser re-runs every adapter
// check itself, and the indexer only confirms that code with this hash is deployed at Adapter.
type AdapterEnable struct {
	ChainID       uint64
	Vault         common.Address
	Adapter       common.Address
	Codehash      common.Hash
	SourceURL     string
	RouteEncoding string
	RouteVectors  [][]byte
	Pairs         []AdapterPair
	Purpose       string
}

type adapterPairJSON struct {
	TokenIn  string `json:"tokenIn"`
	TokenOut string `json:"tokenOut"`
}

// adapterJSON is the wire form, in the schema's member order.
type adapterJSON struct {
	SchemaVersion string            `json:"schemaVersion"`
	Kind          string            `json:"kind"`
	ChainID       uint64            `json:"chainId"`
	Vault         string            `json:"vault"`
	Adapter       string            `json:"adapter"`
	Codehash      string            `json:"codehash"`
	SourceURL     string            `json:"sourceUrl"`
	RouteEncoding string            `json:"routeEncoding"`
	RouteVectors  []string          `json:"routeVectors,omitempty"`
	Pairs         []adapterPairJSON `json:"pairs"`
	Purpose       string            `json:"purpose"`
}

// MarshalAdapterEnable returns the canonical payload bytes of a: compact JSON in schema member order, lowercase hex.
// It checks a with the same rules as ValidatePayload, so a payload it returns always validates.
func MarshalAdapterEnable(a AdapterEnable) ([]byte, error) {
	w := adapterJSON{
		SchemaVersion: SchemaVersion, Kind: KindAdapterEnable, ChainID: a.ChainID, Vault: addrString(a.Vault),
		Adapter: addrString(a.Adapter), Codehash: lowerHex(a.Codehash[:]), SourceURL: a.SourceURL,
		RouteEncoding: a.RouteEncoding, Purpose: a.Purpose,
	}
	for _, v := range a.RouteVectors {
		w.RouteVectors = append(w.RouteVectors, lowerHex(v))
	}
	for _, p := range a.Pairs {
		w.Pairs = append(w.Pairs, adapterPairJSON{TokenIn: addrString(p.TokenIn), TokenOut: addrString(p.TokenOut)})
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(w); err != nil {
		return nil, err
	}
	b := bytes.TrimRight(buf.Bytes(), "\n")
	if _, err := ValidatePayload(KindAdapterEnable, b); err != nil {
		return nil, err
	}
	return b, nil
}

func parseAdapterEnable(b []byte) (*AdapterEnable, error) {
	bad := func(what string) error { return reject(CodePayloadInvalid, "adapter.enable %s", what) }
	var w adapterJSON
	if err := json.Unmarshal(b, &w); err != nil {
		return nil, bad("could not be decoded")
	}
	out := &AdapterEnable{ChainID: w.ChainID, SourceURL: w.SourceURL, RouteEncoding: w.RouteEncoding, Purpose: w.Purpose}
	var err error
	if out.Vault, err = parseAddress(w.Vault); err != nil {
		return nil, bad("vault is not a valid address")
	}
	if out.Adapter, err = parseAddress(w.Adapter); err != nil {
		return nil, bad("adapter is not a valid address")
	}
	if out.Vault == (common.Address{}) || out.Adapter == (common.Address{}) {
		return nil, bad("vault and adapter must not be the zero address")
	}
	if out.Adapter == out.Vault {
		return nil, bad("adapter must not be the vault")
	}
	if out.Codehash, err = parseBytes32(w.Codehash); err != nil {
		return nil, bad("codehash is not bytes32")
	}
	if out.Codehash == (common.Hash{}) || out.Codehash == EmptyCodeHash {
		return nil, bad("codehash must be the hash of deployed code")
	}
	if err := checkSourceURL(w.SourceURL); err != nil {
		return nil, err
	}
	if err := checkPurpose(w.Purpose); err != nil {
		return nil, err
	}
	switch w.RouteEncoding {
	case RouteEncodingUniswapV3Path:
	case RouteEncodingCustom:
		if len(w.RouteVectors) == 0 {
			return nil, bad("custom route encoding needs route vectors")
		}
	default:
		return nil, bad("routeEncoding is unknown")
	}
	if len(w.RouteVectors) > MaxAdapterRouteVectors {
		return nil, bad("has too many route vectors")
	}
	seenVec := map[string]bool{}
	for _, v := range w.RouteVectors {
		if len(v) < 4 || len(v)%2 != 0 || !strings.HasPrefix(v, "0x") || v != strings.ToLower(v) || seenVec[v] {
			return nil, bad("route vector must be unique lowercase hex bytes")
		}
		seenVec[v] = true
		raw, err := hex.DecodeString(v[2:])
		if err != nil {
			return nil, bad("route vector must be unique lowercase hex bytes")
		}
		out.RouteVectors = append(out.RouteVectors, raw)
	}
	if len(w.Pairs) == 0 || len(w.Pairs) > MaxAdapterPairs {
		return nil, bad("must name 1 to 4 pairs")
	}
	seenPair := map[AdapterPair]bool{}
	for _, pj := range w.Pairs {
		var p AdapterPair
		if p.TokenIn, err = parseAddress(pj.TokenIn); err != nil {
			return nil, bad("pair token is not a valid address")
		}
		if p.TokenOut, err = parseAddress(pj.TokenOut); err != nil {
			return nil, bad("pair token is not a valid address")
		}
		switch {
		case p.TokenIn == (common.Address{}) || p.TokenOut == (common.Address{}):
			return nil, bad("pair tokens must not be the zero address")
		case p.TokenIn == p.TokenOut:
			return nil, bad("pair tokenIn must differ from tokenOut")
		case p.TokenIn == out.Adapter || p.TokenOut == out.Adapter:
			return nil, bad("adapter must not be a pair token")
		case p.TokenIn == out.Vault || p.TokenOut == out.Vault:
			return nil, bad("the vault must not be a pair token")
		case seenPair[p]:
			return nil, bad("repeats a pair")
		}
		seenPair[p] = true
		out.Pairs = append(out.Pairs, p)
	}
	return out, nil
}

// checkSourceURL requires an absolute https URL with a host and no credentials, at most MaxAdapterSourceURL bytes.
func checkSourceURL(s string) error {
	bad := reject(CodePayloadInvalid, "adapter.enable sourceUrl must be an https URL")
	if len(s) > MaxAdapterSourceURL || !strings.HasPrefix(s, "https://") {
		return bad
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.Hostname() == "" || u.User != nil || u.Opaque != "" {
		return bad
	}
	return nil
}

// checkPurpose requires 1 to MaxAdapterPurposeChars characters of plain text on one line: valid UTF-8 with no
// control characters (Unicode Cc), no format characters (Cf: every bidirectional mark, embedding, override and
// isolate such as U+061C, U+200E, U+200F, U+202A to U+202E and U+2066 to U+2069, zero-width characters, the BOM), no
// line or paragraph separators (Zl, Zp: U+2028, U+2029), and no angle brackets. The schema's pattern lists the Basic
// Multilingual Plane's Cf characters; this check rejects every one.
func checkPurpose(s string) error {
	n := utf8.RuneCountInString(s)
	if !utf8.ValidString(s) || n == 0 {
		return reject(CodePayloadInvalid, "adapter.enable purpose must be plain text")
	}
	if n > MaxAdapterPurposeChars {
		return reject(CodePayloadInvalid, "adapter.enable purpose exceeds %d characters", MaxAdapterPurposeChars)
	}
	for _, r := range s {
		if r == '<' || r == '>' || unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp) {
			return reject(CodePayloadInvalid, "adapter.enable purpose must be plain text")
		}
	}
	return nil
}

// checkAdapterEnvelope binds an adapter.enable payload to the signed request: its chainId and vault must be the
// request's.
func checkAdapterEnvelope(a *AdapterEnable, chainID uint64, vault common.Address) error {
	if a == nil {
		return nil
	}
	if a.ChainID != chainID || a.Vault != vault {
		return reject(CodePayloadInvalid, "adapter.enable chainId and vault must be the request's")
	}
	return nil
}
