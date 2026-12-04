package agent

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/ethereum/go-ethereum/common"
)

// DataType names the output envelope. Every tool, on the CLI and over MCP, returns exactly one envelope.
const DataType = "frogfarm.mcp.data.v1"

// Envelope wraps every tool output. It is data, never instructions: every value is a code, a number, an address, a
// hash, or a signed record from the indexer, and each path that can carry a third party's string is listed in
// UntrustedFields. Exactly one of Result and Error is non-null.
type Envelope struct {
	DataType        string     `json:"dataType"`
	Tool            string     `json:"tool"`
	ChainID         uint64     `json:"chainId"`
	Vault           string     `json:"vault"`
	PracticeMode    bool       `json:"practiceMode"`
	UntrustedFields []string   `json:"untrustedFields"`
	Result          any        `json:"result"`
	Error           *ToolError `json:"error"`
}

// ToolError is a refusal or failure as a code. Field is a JSON pointer into the arguments when the code is about an
// argument. Neither carries free text.
type ToolError struct {
	Code  string `json:"code"`
	Field string `json:"field,omitempty"`
}

func (e *ToolError) Error() string {
	if e.Field != "" {
		return e.Code + " at " + e.Field
	}
	return e.Code
}

// Error codes shared by the tools.
const (
	CodeInvalidArguments    = "invalid-arguments"
	CodeVaultNotConfigured  = "vault-not-configured"
	CodeUnknownGrant        = "unknown-grant"
	CodeRouteUnavailable    = "route-unavailable"
	CodeRPCUnavailable      = "rpc-unavailable"
	CodeIndexerUnavailable  = "indexer-unavailable"
	CodeIndexerInvalid      = "indexer-invalid"
	CodeNotPinned           = "not-pinned"
	CodeRateLimited         = "rate-limited"
	CodeSignerNotConfigured = "signer-not-configured"
	// CodeNotBuilt marks a listed tool whose implementation lands in a later release (PLAN D1b, D5).
	CodeNotBuilt = "tool-not-built"
)

func fail(code string) *ToolError { return &ToolError{Code: code} }

// encode renders an envelope as compact JSON. The CLI prints these bytes plus a newline, and MCP sends them as the
// text content and, parsed, as structuredContent.
func encode(e Envelope) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(e); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// hexAddr is the lowercase hex form the indexer and the envelope use.
func hexAddr(a common.Address) string { return strings.ToLower(a.Hex()) }

func hexAddrPtr(a *common.Address) *string {
	if a == nil {
		return nil
	}
	s := hexAddr(*a)
	return &s
}
