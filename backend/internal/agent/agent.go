package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/santhosh-tekuri/jsonschema/v6/kind"

	"github.com/Papi94/frog-farm-xyz/backend/internal/mcp"
)

// Version is the frogfarm-agent release.
const Version = "0.1.0"

// CallTimeout bounds one tool call, across every RPC and indexer request it makes.
const CallTimeout = 60 * time.Second

// ReadCallsPerMinute bounds the read tools, so a looping host cannot get the user rate-limited by the RPC or the
// indexer.
const ReadCallsPerMinute = 30

// ChainClient is the RPC access the agent needs. *ethclient.Client satisfies it.
type ChainClient interface {
	CallContract(ctx context.Context, msg ethereum.CallMsg, blockNumber *big.Int) ([]byte, error)
	HeaderByNumber(ctx context.Context, number *big.Int) (*types.Header, error)
	BalanceAt(ctx context.Context, account common.Address, blockNumber *big.Int) (*big.Int, error)
	SuggestGasPrice(ctx context.Context) (*big.Int, error)
}

// Options configure an Agent.
type Options struct {
	Chain Chain
	Vault common.Address
	// Practice is on unless the user started the binary with --live. Every state-changing tool dry-runs in practice.
	Practice bool
	RPC      ChainClient
	Indexer  *Indexer
	Keys     Keys
	// Now is the clock for the read rate limit. Chain times always come from block headers.
	Now func() time.Time
	// Action options (trade.go, report.go, pair.go).
	Actions ActionOptions
	// Binary reports this executable's version and SHA-256 in vault_status. Nil reports the version only.
	Binary func() BinaryInfo
}

// BinaryInfo identifies the running binary, so an agent never has to search the disk for it.
type BinaryInfo struct {
	Version string `json:"version"`
	// SHA256 is the lowercase hex SHA-256 of os.Executable(), or null when it cannot be read.
	SHA256 *string `json:"sha256"`
}

// Agent runs the tools for one chain and one vault.
type Agent struct {
	o       Options
	schemas map[string]*jsonschema.Schema

	mu    sync.Mutex
	reads []time.Time

	act    actionState
	writes writeLimiter
}

// New returns an agent. The vault and chain are fixed for its lifetime.
func New(o Options) (*Agent, error) {
	if o.RPC == nil || o.Indexer == nil {
		return nil, errors.New("agent: RPC and indexer are required")
	}
	if o.Vault == (common.Address{}) {
		return nil, errors.New("agent: a vault is required")
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if err := o.Actions.check(o.Practice); err != nil {
		return nil, err
	}
	if err := o.Actions.Guards.resolve(o.Chain.ChainID); err != nil {
		return nil, err
	}
	schemas, err := compileSchemas()
	if err != nil {
		return nil, err
	}
	return &Agent{o: o, schemas: schemas}, nil
}

func compileSchemas() (map[string]*jsonschema.Schema, error) {
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	out := map[string]*jsonschema.Schema{}
	for _, d := range toolDefs {
		doc, err := jsonschema.UnmarshalJSON(strings.NewReader(d.schema))
		if err != nil {
			return nil, fmt.Errorf("tool %s schema: %w", d.name, err)
		}
		url := "embedded:///tools/" + d.name + ".json"
		if err := c.AddResource(url, doc); err != nil {
			return nil, err
		}
		s, err := c.Compile(url)
		if err != nil {
			return nil, fmt.Errorf("tool %s schema: %w", d.name, err)
		}
		out[d.name] = s
	}
	return out, nil
}

var _ mcp.Tools = (*Agent)(nil)

// Call runs one tool and returns its envelope. The CLI prints Result.Text; MCP sends the same bytes. Only an unknown
// tool name is an error; every refusal is an envelope with IsError.
func (a *Agent) Call(ctx context.Context, name string, args json.RawMessage) (mcp.Result, error) {
	var def *toolDef
	for i := range toolDefs {
		if toolDefs[i].name == name {
			def = &toolDefs[i]
		}
	}
	if def == nil {
		return mcp.Result{}, mcp.ErrUnknownTool
	}
	env := Envelope{
		DataType:        DataType,
		Tool:            name,
		ChainID:         a.o.Chain.ChainID,
		Vault:           hexAddr(a.o.Vault),
		PracticeMode:    a.o.Practice,
		UntrustedFields: []string{},
	}
	ctx, cancel := context.WithTimeout(ctx, CallTimeout)
	defer cancel()
	result, terr := a.run(ctx, def, args)
	if terr != nil {
		env.Error = terr
	} else {
		env.Result = result
		if def.untrusted != nil {
			env.UntrustedFields = def.untrusted
		}
	}
	text, err := encode(env)
	if err != nil {
		return mcp.Result{}, err
	}
	return mcp.Result{Text: text, Structured: text, IsError: terr != nil}, nil
}

func (a *Agent) run(ctx context.Context, def *toolDef, args json.RawMessage) (any, *ToolError) {
	if len(bytes.TrimSpace(args)) == 0 || bytes.Equal(bytes.TrimSpace(args), []byte("null")) {
		args = json.RawMessage("{}")
	}
	if terr := a.validate(def.name, args); terr != nil {
		return nil, terr
	}
	var target struct {
		Vault string `json:"vault"`
	}
	_ = json.Unmarshal(args, &target)
	if target.Vault != "" && !strings.EqualFold(target.Vault, a.o.Vault.Hex()) {
		return nil, &ToolError{Code: CodeVaultNotConfigured, Field: "/vault"}
	}
	switch def.key {
	case keyOperator:
		if a.o.Keys.Operator() == nil {
			return nil, fail(CodeSignerNotConfigured)
		}
	case keyReporter:
		if a.o.Keys.Reporter() == nil {
			return nil, fail(CodeSignerNotConfigured)
		}
	}
	if def.readOnly && !a.allowRead() {
		return nil, fail(CodeRateLimited)
	}
	if !def.readOnly {
		if terr := a.allowWrite(def.name); terr != nil {
			return nil, terr
		}
	}
	return def.run(a, ctx, args)
}

// validate checks args against the tool's input schema. additionalProperties is false on every schema, so an
// argument the schema does not name, such as a private key, is refused before any tool code runs.
func (a *Agent) validate(name string, args json.RawMessage) *ToolError {
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(args))
	if err != nil {
		return fail(CodeInvalidArguments)
	}
	if err := a.schemas[name].Validate(inst); err != nil {
		return &ToolError{Code: CodeInvalidArguments, Field: schemaField(err)}
	}
	return nil
}

// schemaField returns a JSON pointer to the offending argument. An argument the schema does not name is reported
// first, pointing at that argument. The pointer is built from argument names and capped, so it cannot carry a long
// string back.
func schemaField(err error) string {
	var ve *jsonschema.ValidationError
	if !errors.As(err, &ve) {
		return ""
	}
	loc := leaf(ve).InstanceLocation
	if ap := findAdditional(ve); ap != nil {
		loc = append(append([]string(nil), ap.InstanceLocation...), ap.ErrorKind.(*kind.AdditionalProperties).Properties[0])
	}
	var b strings.Builder
	for _, tok := range loc {
		b.WriteByte('/')
		b.WriteString(strings.NewReplacer("~", "~0", "/", "~1").Replace(tok))
	}
	s := b.String()
	if len(s) > 64 || !printableASCII(s) {
		return "/"
	}
	return s
}

func leaf(ve *jsonschema.ValidationError) *jsonschema.ValidationError {
	for len(ve.Causes) > 0 {
		ve = ve.Causes[0]
	}
	return ve
}

func findAdditional(ve *jsonschema.ValidationError) *jsonschema.ValidationError {
	if ap, ok := ve.ErrorKind.(*kind.AdditionalProperties); ok && len(ap.Properties) > 0 {
		return ve
	}
	for _, c := range ve.Causes {
		if f := findAdditional(c); f != nil {
			return f
		}
	}
	return nil
}

func printableASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

// allowRead applies ReadCallsPerMinute over a sliding minute.
func (a *Agent) allowRead() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.o.Now()
	cut := now.Add(-time.Minute)
	keep := a.reads[:0]
	for _, t := range a.reads {
		if t.After(cut) {
			keep = append(keep, t)
		}
	}
	a.reads = keep
	if len(a.reads) >= ReadCallsPerMinute {
		return false
	}
	a.reads = append(a.reads, now)
	return true
}

// decodeArgs decodes validated arguments strictly.
func decodeArgs(args json.RawMessage, v any) *ToolError {
	dec := json.NewDecoder(bytes.NewReader(args))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return fail(CodeInvalidArguments)
	}
	return nil
}

// CheckKeys refuses configured keys that must never belong to an agent: the vault owner's, the vault's own address,
// and a Frog Farm house operator. It reads owner() and is a no-op when no key is configured.
func (a *Agent) CheckKeys(ctx context.Context) error {
	op, rp := a.o.Keys.Operator(), a.o.Keys.Reporter()
	if op == nil && rp == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, CallTimeout)
	defer cancel()
	owner, err := a.owner(ctx)
	if err != nil {
		return fmt.Errorf("read the vault owner to check the agent keys: %w", err)
	}
	for _, k := range []struct {
		name string
		addr *common.Address
	}{{"operator", op}, {"reporter", rp}} {
		switch {
		case k.addr == nil:
		case *k.addr == owner:
			return fmt.Errorf("the %s key is the vault owner's key: use a separate agent key, never the owner wallet", k.name)
		case *k.addr == a.o.Vault:
			return fmt.Errorf("the %s key's address is the vault", k.name)
		case a.o.Chain.IsHouseOperator(*k.addr):
			return fmt.Errorf("the %s key is a Frog Farm house operator", k.name)
		}
	}
	return nil
}
