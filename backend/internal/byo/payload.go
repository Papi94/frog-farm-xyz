package byo

import (
	"bytes"
	"embed"
	"encoding/json"
	"fmt"
	"math/big"
	"sync"

	"github.com/ethereum/go-ethereum/common"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// schemaFS holds copies of schemas/byo/proposal.*.v1.schema.json and of schemas/reports/payloads/hold.v2.schema.json,
// whose $defs.reason the proposal schemas reference. go:embed cannot reach outside the module, so
// TestEmbeddedSchemasMatchSpec fails when a copy differs. Refresh them from backend/ with
//
//	cp ../schemas/byo/proposal.*.v1.schema.json ../schemas/reports/payloads/hold.v2.schema.json internal/byo/schemas/
//
//go:embed schemas/*.schema.json
var schemaFS embed.FS

var compiledSchemas = sync.OnceValues(func() (map[string]*jsonschema.Schema, error) {
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	ids := map[string]string{}
	entries, err := schemaFS.ReadDir("schemas")
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		b, err := schemaFS.ReadFile("schemas/" + e.Name())
		if err != nil {
			return nil, err
		}
		doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
		if err != nil {
			return nil, fmt.Errorf("byo schema %s: %w", e.Name(), err)
		}
		id, _ := doc.(map[string]any)["$id"].(string)
		if id == "" {
			return nil, fmt.Errorf("byo schema %s has no $id", e.Name())
		}
		if err := c.AddResource(id, doc); err != nil {
			return nil, err
		}
		ids[e.Name()] = id
	}
	out := map[string]*jsonschema.Schema{}
	for _, kind := range []string{KindPermitGrant, KindPermitChange, KindPermitRevoke, KindAdapterEnable} {
		id, ok := ids["proposal."+kind+".v1.schema.json"]
		if !ok {
			return nil, fmt.Errorf("byo schema for %s is not embedded", kind)
		}
		s, err := c.Compile(id)
		if err != nil {
			return nil, fmt.Errorf("byo schema %s: %w", kind, err)
		}
		out[kind] = s
	}
	return out, nil
})

// GrantParams is FrogVault.GrantParams minus operator, which the signed message carries.
type GrantParams struct {
	Adapter                common.Address
	TokenIn                common.Address
	TokenOut               common.Address
	MaxAmountPerTrade      *big.Int
	TotalBudget            *big.Int
	Expiry                 uint64
	MaxExecutionsPerWindow uint32
	WindowSeconds          uint32
	RouteHashes            []common.Hash
}

// Payload is a checked proposal payload. Grant is set for permit.grant and permit.change, ReplaceGrantIDs for
// permit.change, GrantIDs for permit.revoke, and Adapter for adapter.enable. Reason is the optional typed reason,
// verbatim.
type Payload struct {
	Kind            string
	Grant           *GrantParams
	ReplaceGrantIDs []*big.Int
	GrantIDs        []*big.Int
	Adapter         *AdapterEnable
	Reason          json.RawMessage
}

type grantJSON struct {
	Adapter                string   `json:"adapter"`
	TokenIn                string   `json:"tokenIn"`
	TokenOut               string   `json:"tokenOut"`
	MaxAmountPerTrade      string   `json:"maxAmountPerTrade"`
	TotalBudget            string   `json:"totalBudget"`
	Expiry                 string   `json:"expiry"`
	MaxExecutionsPerWindow uint32   `json:"maxExecutionsPerWindow"`
	WindowSeconds          uint32   `json:"windowSeconds"`
	RouteHashes            []string `json:"routeHashes"`
}

type payloadJSON struct {
	SchemaVersion   string          `json:"schemaVersion"`
	Kind            string          `json:"kind"`
	Grant           *grantJSON      `json:"grant"`
	ReplaceGrantIDs []string        `json:"replaceGrantIds"`
	GrantIDs        []string        `json:"grantIds"`
	Reason          json.RawMessage `json:"reason"`
}

// ValidatePayload checks payload bytes for kind: the byte rules shared with report payloads (UTF-8 JSON object, at
// most MaxPayloadBytes, no repeated member names), the kind's JSON Schema, and the rules a schema cannot state, which
// FrogVault would otherwise reject at grant time: non-zero adapter and tokens, tokenIn != tokenOut,
// maxAmountPerTrade <= totalBudget, and unique field keys within the reason. For adapter.enable: non-zero vault and
// adapter, adapter != vault and not a pair token, a codehash of real code, an https source URL, plain-text purpose,
// unique route vectors and pairs, and route vectors for a custom encoding. Binding the payload's chainId and vault to
// the signed request is the verifier's step (Verify, CheckPayload).
func ValidatePayload(kind string, b []byte) (Payload, error) {
	if !ValidKind(kind) {
		return Payload{}, reject(CodeUnknownKind, "kind is not a proposal kind")
	}
	if err := report.CheckPayload(b); err != nil {
		if report.CodeOf(err) == report.CodePayloadTooLarge {
			return Payload{}, reject(CodePayloadTooLarge, "payload exceeds %d bytes", MaxPayloadBytes)
		}
		return Payload{}, reject(CodePayloadInvalid, "payload must be one UTF-8 JSON object with unique member names")
	}
	schemas, err := compiledSchemas()
	if err != nil {
		return Payload{}, err
	}
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
	if err != nil {
		return Payload{}, reject(CodePayloadInvalid, "payload is not JSON")
	}
	if err := schemas[kind].Validate(inst); err != nil {
		return Payload{}, reject(CodePayloadInvalid, "payload does not match the %s schema", kind)
	}
	if kind == KindAdapterEnable {
		a, err := parseAdapterEnable(b)
		if err != nil {
			return Payload{}, err
		}
		return Payload{Kind: kind, Adapter: a}, nil
	}
	var p payloadJSON
	if err := json.Unmarshal(b, &p); err != nil {
		return Payload{}, reject(CodePayloadInvalid, "payload could not be decoded")
	}
	out := Payload{Kind: p.Kind, Reason: p.Reason}
	if p.Grant != nil {
		g, err := p.Grant.parse()
		if err != nil {
			return Payload{}, err
		}
		out.Grant = g
	}
	if out.ReplaceGrantIDs, err = grantIDs(p.ReplaceGrantIDs); err != nil {
		return Payload{}, err
	}
	if out.GrantIDs, err = grantIDs(p.GrantIDs); err != nil {
		return Payload{}, err
	}
	if err := uniqueReasonKeys(p.Reason); err != nil {
		return Payload{}, err
	}
	return out, nil
}

func (g grantJSON) parse() (*GrantParams, error) {
	bad := func(what string) error { return reject(CodePayloadInvalid, "grant %s", what) }
	var out GrantParams
	var err error
	for _, f := range []struct {
		s   string
		dst *common.Address
	}{{g.Adapter, &out.Adapter}, {g.TokenIn, &out.TokenIn}, {g.TokenOut, &out.TokenOut}} {
		if *f.dst, err = parseAddress(f.s); err != nil {
			return nil, bad("address is not a valid address")
		}
		if *f.dst == (common.Address{}) {
			return nil, bad("adapter and tokens must not be the zero address")
		}
	}
	if out.TokenIn == out.TokenOut {
		return nil, bad("tokenIn must differ from tokenOut")
	}
	var ok bool
	if out.MaxAmountPerTrade, ok = new(big.Int).SetString(g.MaxAmountPerTrade, 10); !ok {
		return nil, bad("maxAmountPerTrade is not an integer")
	}
	if out.TotalBudget, ok = new(big.Int).SetString(g.TotalBudget, 10); !ok {
		return nil, bad("totalBudget is not an integer")
	}
	if out.MaxAmountPerTrade.BitLen() > 256 || out.TotalBudget.BitLen() > 256 {
		return nil, bad("amount exceeds uint256")
	}
	if out.MaxAmountPerTrade.Cmp(out.TotalBudget) > 0 {
		return nil, bad("maxAmountPerTrade must not exceed totalBudget")
	}
	if out.Expiry, err = parseUint64(g.Expiry); err != nil {
		return nil, bad("expiry is not a uint64")
	}
	out.MaxExecutionsPerWindow, out.WindowSeconds = g.MaxExecutionsPerWindow, g.WindowSeconds
	for _, h := range g.RouteHashes {
		rh, err := parseBytes32(h)
		if err != nil {
			return nil, bad("route hash is not bytes32")
		}
		out.RouteHashes = append(out.RouteHashes, rh)
	}
	return &out, nil
}

func grantIDs(ss []string) ([]*big.Int, error) {
	var out []*big.Int
	for _, s := range ss {
		g, ok := new(big.Int).SetString(s, 10)
		if !ok || g.Sign() <= 0 || g.BitLen() > 256 {
			return nil, reject(CodePayloadInvalid, "grant id is not a positive uint256")
		}
		out = append(out, g)
	}
	return out, nil
}

func uniqueReasonKeys(raw json.RawMessage) error {
	if len(raw) == 0 {
		return nil
	}
	var r struct {
		Fields []struct {
			Key string `json:"key"`
		} `json:"fields"`
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		return reject(CodePayloadInvalid, "reason could not be decoded")
	}
	seen := map[string]bool{}
	for _, f := range r.Fields {
		if seen[f.Key] {
			return reject(CodePayloadInvalid, "reason repeats a field key")
		}
		seen[f.Key] = true
	}
	return nil
}
