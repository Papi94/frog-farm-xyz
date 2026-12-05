package agent

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"slices"
	"strings"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// propose_adapter codes.
const (
	// CodeAdapterIsVault: the adapter address is the vault itself.
	CodeAdapterIsVault = "adapter-is-vault"
	// CodeAdapterIsToken: the adapter address is a token the manifest pins on this chain.
	CodeAdapterIsToken = "adapter-is-token"
	// CodeAdapterIsAgent: the adapter address is one of the agent's own keys or a house operator.
	CodeAdapterIsAgent = "adapter-is-agent"
	// CodeAdapterNoCode: there is no runtime code at the adapter address at the latest block.
	CodeAdapterNoCode = "adapter-no-code"
	// CodeAdapterEnabled: the vault already has the adapter enabled; propose a permit.grant that uses it instead.
	CodeAdapterEnabled = "adapter-enabled"
)

// DeliveryInbox: the request was also sent to the indexer's inbox (POST /v1/byo/proposals); the link works either way.
const DeliveryInbox = "deep-link-and-inbox"

// AdapterPair is one pair of an adapter proposal, with pinned symbols.
type AdapterPair struct {
	TokenIn  TokenRef `json:"tokenIn"`
	TokenOut TokenRef `json:"tokenOut"`
}

// AdapterProposalResult is the propose_adapter result. Link opens the request in the Frog Farm app, where the
// browser re-runs every adapter check itself before the owner can sign setAdapter(adapter, true). The agent's
// purpose line and source URL are in the signed payload; they are not echoed here.
type AdapterProposalResult struct {
	DryRun        bool          `json:"dryRun"`
	ProposalKind  string        `json:"proposalKind"`
	Delivery      string        `json:"delivery"`
	Link          string        `json:"link"`
	Adapter       string        `json:"adapter"`
	Codehash      string        `json:"codehash"`
	CodeSize      int           `json:"codeSize"`
	RouteEncoding string        `json:"routeEncoding"`
	RouteVectors  int           `json:"routeVectors"`
	Pairs         []AdapterPair `json:"pairs"`
	Operator      string        `json:"operator"`
	Proposer      string        `json:"proposer"`
	Nonce         string        `json:"nonce"`
	IssuedAt      string        `json:"issuedAt"`
	ExpiresAt     string        `json:"expiresAt"`
	BasedOnBlock  string        `json:"basedOnBlock"`
	StateHash     string        `json:"stateHash"`
	PayloadHash   string        `json:"payloadHash"`
	// Submission is the inbox's answer: practice-skipped in practice mode, else the ingest's status and code.
	Submission Submission `json:"submission"`
}

type adapterPairArgs struct {
	TokenIn  string `json:"tokenIn"`
	TokenOut string `json:"tokenOut"`
}

type proposeAdapterArgs struct {
	Vault         string            `json:"vault"`
	Adapter       string            `json:"adapter"`
	SourceURL     string            `json:"sourceUrl"`
	RouteEncoding string            `json:"routeEncoding"`
	RouteVectors  []string          `json:"routeVectors"`
	Pairs         []adapterPairArgs `json:"pairs"`
	Purpose       string            `json:"purpose"`
}

// codeReader is the part of *ethclient.Client propose_adapter needs beyond ChainClient.
type codeReader interface {
	CodeAt(ctx context.Context, account common.Address, blockNumber *big.Int) ([]byte, error)
}

// proposeAdapter signs an adapter.enable request with the operator key: the agent asks the owner to enable an
// adapter it built. It reads the adapter's runtime code at the latest block and computes the codehash itself, and
// refuses an address with no code, the vault, a pinned token, the agent's own addresses, an already-enabled adapter,
// pairs outside the manifest, and uniswap-v3-path route vectors that do not run from a pair's tokenIn to its
// tokenOut. It returns the /inbox/ link, like propose_permission. In live mode it also posts the request to the
// indexer inbox, which reads the code again; in practice mode it sends nothing.
func (a *Agent) proposeAdapter(ctx context.Context, args json.RawMessage) (any, *ToolError) {
	var in proposeAdapterArgs
	if terr := decodeArgs(args, &in); terr != nil {
		return nil, terr
	}
	op := a.o.Keys.Operator()
	if op == nil {
		return nil, fail(CodeSignerNotConfigured)
	}
	if a.o.Chain.IsHouseOperator(*op) {
		return nil, fail(CodeHouseOperator)
	}
	if a.o.Chain.AppBaseURL == "" {
		return nil, fail(CodeAppNotConfigured)
	}
	c := a.o.Chain
	adapter := common.HexToAddress(in.Adapter)
	switch _, isToken := c.Token(adapter); {
	case adapter == (common.Address{}):
		return nil, &ToolError{Code: CodeInvalidArguments, Field: "/adapter"}
	case adapter == a.o.Vault:
		return nil, &ToolError{Code: CodeAdapterIsVault, Field: "/adapter"}
	case isToken:
		return nil, &ToolError{Code: CodeAdapterIsToken, Field: "/adapter"}
	case adapter == *op || (a.o.Keys.Reporter() != nil && adapter == *a.o.Keys.Reporter()) || c.IsHouseOperator(adapter):
		return nil, &ToolError{Code: CodeAdapterIsAgent, Field: "/adapter"}
	}
	var pairs []byo.AdapterPair
	out := AdapterProposalResult{
		DryRun: a.o.Practice, ProposalKind: byo.KindAdapterEnable, Delivery: DeliveryDeepLinkOnly,
		Adapter: hexAddr(adapter), RouteEncoding: in.RouteEncoding, RouteVectors: len(in.RouteVectors),
		Pairs: []AdapterPair{}, Submission: Submission{Status: SubmitPracticeSkipped},
	}
	cr, ok := a.o.RPC.(codeReader)
	if !ok {
		return nil, fail(CodeRPCUnavailable)
	}
	// A pair token is a pinned token or, on a testnet, any deployed contract: an agent-built adapter may trade tokens
	// the owner adds to the vault for it (setTokens), such as Aave's aTokens.
	tokenOK := func(ctx context.Context, t common.Address) (bool, *ToolError) {
		if _, pinned := c.Token(t); pinned {
			return true, nil
		}
		if !c.Testnet || t == a.o.Vault || t == adapter {
			return false, nil
		}
		code, err := cr.CodeAt(ctx, t, nil)
		if err != nil {
			return false, fail(CodeRPCUnavailable)
		}
		return len(code) > 0, nil
	}
	for i, p := range in.Pairs {
		tin, tout := common.HexToAddress(p.TokenIn), common.HexToAddress(p.TokenOut)
		field := "/pairs/" + itoa(i)
		for _, side := range []struct {
			t     common.Address
			field string
		}{{tin, field + "/tokenIn"}, {tout, field + "/tokenOut"}} {
			good, terr := tokenOK(ctx, side.t)
			if terr != nil {
				return nil, terr
			}
			if !good {
				return nil, &ToolError{Code: CodeTokenNotPinned, Field: side.field}
			}
		}
		pair := byo.AdapterPair{TokenIn: tin, TokenOut: tout}
		if tin == tout || slices.Contains(pairs, pair) {
			return nil, &ToolError{Code: CodeInvalidArguments, Field: field}
		}
		pairs = append(pairs, pair)
		out.Pairs = append(out.Pairs, AdapterPair{TokenIn: a.tokenRef(tin), TokenOut: a.tokenRef(tout)})
	}
	var vectors [][]byte
	for i, v := range in.RouteVectors {
		b, err := hex.DecodeString(strings.TrimPrefix(strings.ToLower(v), "0x"))
		if err != nil || len(b) == 0 {
			return nil, &ToolError{Code: CodeInvalidArguments, Field: "/routeVectors/" + itoa(i)}
		}
		if in.RouteEncoding == byo.RouteEncodingUniswapV3Path && !v3PathForPair(b, pairs) {
			return nil, &ToolError{Code: CodeInvalidArguments, Field: "/routeVectors/" + itoa(i)}
		}
		vectors = append(vectors, b)
	}

	head, terr := a.head(ctx)
	if terr != nil {
		return nil, terr
	}
	code, err := cr.CodeAt(ctx, adapter, head.Number)
	if err != nil {
		return nil, fail(CodeRPCUnavailable)
	}
	if len(code) == 0 {
		return nil, &ToolError{Code: CodeAdapterNoCode, Field: "/adapter"}
	}
	enabled, err := vault.NewClient(atBlock{a.o.RPC, head.Number}, a.o.Vault).IsAdapterEnabled(ctx, adapter)
	if err != nil {
		return nil, fail(CodeRPCUnavailable)
	}
	if enabled {
		return nil, &ToolError{Code: CodeAdapterEnabled, Field: "/adapter"}
	}
	codehash := crypto.Keccak256Hash(code)
	payload, err := byo.MarshalAdapterEnable(byo.AdapterEnable{
		ChainID: c.ChainID, Vault: a.o.Vault, Adapter: adapter, Codehash: codehash, SourceURL: in.SourceURL,
		RouteEncoding: in.RouteEncoding, RouteVectors: vectors, Pairs: pairs, Purpose: in.Purpose,
	})
	if err != nil {
		return nil, &ToolError{Code: CodeInvalidArguments, Field: adapterPayloadField(in)}
	}
	now := uint64(a.o.Now().Unix())
	nonce, terr := a.nextNonce(proposalNonceKey(c.ChainID, a.o.Vault, *op), now)
	if terr != nil {
		return nil, terr
	}
	p := byo.Proposal{
		Vault: a.o.Vault, Operator: *op, Proposer: *op, Nonce: nonce, IssuedAt: now,
		ExpiresAt: now + byo.DefaultProposalLifetime, Kind: byo.KindAdapterEnable, BasedOnBlock: head.Number.Uint64(),
		StateHash: byo.StateHash(nil, nil, []byo.AdapterState{{Adapter: adapter, Enabled: enabled}}),
	}
	link, request, err := BuildProposal(c.ChainID, c.AppBaseURL, p, payload, a.o.Keys.OperatorKey(), nil)
	if err != nil {
		return nil, fail(CodeSignerNotConfigured)
	}
	out.Link, out.Codehash, out.CodeSize = link, hexHash(codehash), len(code)
	out.Operator, out.Proposer = hexAddr(*op), hexAddr(*op)
	out.Nonce, out.IssuedAt, out.ExpiresAt = u64(nonce), u64(p.IssuedAt), u64(p.ExpiresAt)
	out.BasedOnBlock, out.StateHash, out.PayloadHash = u64(p.BasedOnBlock), hexHash(p.StateHash), hexHash(p.PayloadHash)
	// Kept for execute_trade's custom-adapter rules: the codehash this agent proposed and its route vectors.
	if terr := a.saveAdapterProposal(adapter, request); terr != nil {
		return nil, terr
	}
	if a.o.Practice {
		return out, nil
	}
	sub, terr := a.postIngestCodes(ctx, PathBYOProposals, request, isProposalCode)
	if terr != nil {
		// No inbox for this chain: the link alone delivers the request.
		code := terr.Code
		sub = Submission{Status: SubmitFailed, Code: &code}
	}
	out.Submission = sub
	if sub.Status == SubmitAccepted {
		out.Delivery = DeliveryInbox
	}
	return out, nil
}

// PathBYOProposals is the BYO ingest's proposal route.
const PathBYOProposals = "/v1/byo/proposals"

// proposalCodes are the codes of schemas/byo/proposal-response.v1.schema.json.
var proposalCodes = []string{
	"accepted", "duplicate", "malformed", "unsupported-chain", "unknown-vault", "unknown-kind", "nonzero-playbook",
	"bad-expiry", "expired", "clock-skew", "payload-hash-mismatch", "payload-invalid", "payload-too-large",
	"bad-signature", "signer-mismatch", "reporter-not-authorized", "operator-mismatch", "grant-revoked",
	"adapter-no-code", "adapter-codehash-mismatch", "stale-nonce", "nonce-too-high", "quota-exceeded", "rate-limited",
	"unavailable",
}

func isProposalCode(code string) bool { return slices.Contains(proposalCodes, code) }

// v3PathForPair reports whether b is a Uniswap v3 path (tokenIn, then fee and token per hop) from one pair's tokenIn
// to its tokenOut.
func v3PathForPair(b []byte, pairs []byo.AdapterPair) bool {
	if len(b) < 43 || (len(b)-20)%23 != 0 {
		return false
	}
	first, last := common.BytesToAddress(b[:20]), common.BytesToAddress(b[len(b)-20:])
	return slices.Contains(pairs, byo.AdapterPair{TokenIn: first, TokenOut: last})
}

// adapterPayloadField names the argument a payload rule most likely refused.
func adapterPayloadField(in proposeAdapterArgs) string {
	switch {
	case !strings.HasPrefix(in.SourceURL, "https://"):
		return "/sourceUrl"
	case in.RouteEncoding == byo.RouteEncodingCustom && len(in.RouteVectors) == 0:
		return "/routeVectors"
	}
	return "/purpose"
}
