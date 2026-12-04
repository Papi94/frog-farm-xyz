// Package route finds adapter routes for a swap: a Uniswap Trading API quote (advisory only) converted to a packed v3
// path, and configured static routes as a fallback. Each static route names its encoding (v3-path, token-pair, or
// v4-poolkey) and is validated strictly against the swap's tokens. The vault only executes routes whose keccak256 hash
// the grant allows, and the policy checks that on-chain before using any candidate.
package route

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

const (
	// SourceUniswapAPI marks a route converted from a Trading API quote.
	SourceUniswapAPI = "uniswap-api"
	// SourceStatic marks a configured static route.
	SourceStatic = "static"

	// MaxV3Hops bounds converted v3 paths.
	MaxV3Hops = 4
	// DefaultMaxResponseBytes bounds a Trading API quote response.
	DefaultMaxResponseBytes = 256 << 10

	quotePath = "/v1/quote"
)

// Errors callers can match.
var (
	ErrNotClassic     = errors.New("quote routing is not CLASSIC")
	ErrUnsupported    = errors.New("quote route cannot be converted to a v3 path")
	ErrOversize       = errors.New("quote response too large")
	ErrStatus         = errors.New("unexpected quote status")
	errTokenMismatch  = errors.New("quote route does not connect the requested tokens")
	errMissingAddress = errors.New("quote hop missing token address")
)

// Candidate is one route the policy may try.
type Candidate struct {
	Source string `json:"source"`
	// Encoding is how the adapter reads Path.
	Encoding Encoding `json:"encoding"`
	Path     []byte   `json:"-"`
	// PathHex is Path as 0x hex, for audit records.
	PathHex string `json:"path"`
	// Hash is keccak256(Path), the value the grant must allow.
	Hash common.Hash `json:"routeHash"`
	// AdvisoryAmountOut is the API's quoted output. It is untrusted and never used as a minimum.
	AdvisoryAmountOut *big.Int `json:"advisoryAmountOut,omitempty"`
}

// Token is a quote hop token.
type Token struct {
	Address string `json:"address"`
}

// Hop is one pool in a quote route.
type Hop struct {
	Type      string          `json:"type"`
	Address   string          `json:"address"`
	TokenIn   Token           `json:"tokenIn"`
	TokenOut  Token           `json:"tokenOut"`
	Fee       json.RawMessage `json:"fee"`
	Hooks     string          `json:"hooks"`
	AmountIn  string          `json:"amountIn"`
	AmountOut string          `json:"amountOut"`
}

// QuoteOutput is the quoted output amount.
type QuoteOutput struct {
	Amount string `json:"amount"`
	Token  string `json:"token"`
}

// QuoteBody is the subset of the classic quote the orchestrator reads.
type QuoteBody struct {
	ChainID uint64      `json:"chainId"`
	Output  QuoteOutput `json:"output"`
	Route   [][]Hop     `json:"route"`
}

// Quote is the subset of a Trading API /v1/quote response the orchestrator reads. Unknown fields are ignored because
// the response is large and evolves; every field used here is validated.
type Quote struct {
	RequestID string     `json:"requestId"`
	Routing   string     `json:"routing"`
	Quote     *QuoteBody `json:"quote"`
}

// ParseQuote decodes a quote response and requires CLASSIC routing.
func ParseQuote(body []byte) (Quote, error) {
	var q Quote
	dec := json.NewDecoder(bytes.NewReader(body))
	if err := dec.Decode(&q); err != nil {
		return Quote{}, fmt.Errorf("decode quote: %w", err)
	}
	if q.Routing != "CLASSIC" {
		return Quote{}, fmt.Errorf("%w: %q", ErrNotClassic, q.Routing)
	}
	if q.Quote == nil {
		return Quote{}, errors.New("quote body missing")
	}
	return q, nil
}

// V3Path converts a single-path, v3-only quote route into a packed path tokenIn | fee | token | ... | tokenOut.
func V3Path(q Quote, tokenIn, tokenOut common.Address) ([]byte, error) {
	if q.Quote == nil || len(q.Quote.Route) != 1 {
		return nil, fmt.Errorf("%w: need exactly one path", ErrUnsupported)
	}
	hops := q.Quote.Route[0]
	if len(hops) == 0 || len(hops) > MaxV3Hops {
		return nil, fmt.Errorf("%w: need 1 to %d hops", ErrUnsupported, MaxV3Hops)
	}
	path := make([]byte, 0, 20+23*len(hops))
	cur := tokenIn
	path = append(path, cur.Bytes()...)
	for _, h := range hops {
		if h.Type != "v3-pool" {
			return nil, fmt.Errorf("%w: hop type %q", ErrUnsupported, h.Type)
		}
		in, err := hexAddress(h.TokenIn.Address)
		if err != nil {
			return nil, err
		}
		out, err := hexAddress(h.TokenOut.Address)
		if err != nil {
			return nil, err
		}
		if in != cur || out == in {
			return nil, errTokenMismatch
		}
		fee, err := parseFee(h.Fee)
		if err != nil {
			return nil, err
		}
		var f [4]byte
		binary.BigEndian.PutUint32(f[:], fee)
		path = append(path, f[1:]...)
		path = append(path, out.Bytes()...)
		cur = out
	}
	if cur != tokenOut {
		return nil, errTokenMismatch
	}
	return path, nil
}

func hexAddress(s string) (common.Address, error) {
	if len(s) != 42 || !strings.HasPrefix(s, "0x") || !common.IsHexAddress(s) {
		return common.Address{}, errMissingAddress
	}
	return common.HexToAddress(s), nil
}

// parseFee accepts the fee as a JSON string or number and requires a valid uint24 Uniswap v3 fee.
func parseFee(raw json.RawMessage) (uint32, error) {
	s := strings.Trim(string(raw), `"`)
	v, err := strconv.ParseUint(s, 10, 32)
	if err != nil || v == 0 || v >= 1<<24 {
		return 0, fmt.Errorf("%w: invalid fee %s", ErrUnsupported, string(raw))
	}
	return uint32(v), nil
}

// AmountOut returns the quote's advisory output amount, if parseable.
func (q Quote) AmountOut() *big.Int {
	if q.Quote == nil {
		return nil
	}
	v, ok := new(big.Int).SetString(q.Quote.Output.Amount, 10)
	if !ok || v.Sign() < 0 {
		return nil
	}
	return v
}

// QuoteRequest is a Trading API exact-input quote request.
type QuoteRequest struct {
	ChainID  uint64
	TokenIn  common.Address
	TokenOut common.Address
	Amount   *big.Int
	Swapper  common.Address
}

type apiRequest struct {
	Type              string   `json:"type"`
	Amount            string   `json:"amount"`
	TokenInChainID    uint64   `json:"tokenInChainId"`
	TokenOutChainID   uint64   `json:"tokenOutChainId"`
	TokenIn           string   `json:"tokenIn"`
	TokenOut          string   `json:"tokenOut"`
	Swapper           string   `json:"swapper"`
	Protocols         []string `json:"protocols"`
	SlippageTolerance float64  `json:"slippageTolerance"`
}

// Uniswap is a Trading API client that only calls /v1/quote. It never calls /swap or forwards API calldata.
type Uniswap struct {
	endpoint string
	apiKey   redact.Secret
	client   *http.Client
	maxBytes int64
}

// NewUniswap returns a quote client. The base URL must be https.
func NewUniswap(baseURL string, apiKey redact.Secret, timeout time.Duration, client *http.Client) (*Uniswap, error) {
	u, err := url.Parse(baseURL)
	if err != nil || u.Host == "" {
		return nil, errors.New("invalid Uniswap API URL")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost")) {
		return nil, errors.New("Uniswap API URL must use https")
	}
	if !apiKey.IsSet() {
		return nil, errors.New("Uniswap API key is not set")
	}
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	if client == nil {
		client = &http.Client{}
	}
	cc := *client
	cc.Timeout = timeout
	cc.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	u.Path = strings.TrimSuffix(u.Path, "/") + quotePath
	return &Uniswap{endpoint: u.String(), apiKey: apiKey, client: &cc, maxBytes: DefaultMaxResponseBytes}, nil
}

// Quote requests an exact-input classic quote.
func (c *Uniswap) Quote(ctx context.Context, r QuoteRequest) (Quote, error) {
	if r.Amount == nil || r.Amount.Sign() <= 0 {
		return Quote{}, errors.New("quote amount must be positive")
	}
	body, err := json.Marshal(apiRequest{
		Type:              "EXACT_INPUT",
		Amount:            r.Amount.String(),
		TokenInChainID:    r.ChainID,
		TokenOutChainID:   r.ChainID,
		TokenIn:           r.TokenIn.Hex(),
		TokenOut:          r.TokenOut.Hex(),
		Swapper:           r.Swapper.Hex(),
		Protocols:         []string{"V2", "V3", "V4"},
		SlippageTolerance: 0.5,
	})
	if err != nil {
		return Quote{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(body))
	if err != nil {
		return Quote{}, err
	}
	req.Header.Set("x-api-key", c.apiKey.Value())
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := c.client.Do(req)
	if err != nil {
		return Quote{}, fmt.Errorf("uniswap quote: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, c.maxBytes+1))
	if err != nil {
		return Quote{}, err
	}
	if int64(len(raw)) > c.maxBytes {
		return Quote{}, ErrOversize
	}
	if resp.StatusCode != http.StatusOK {
		return Quote{}, fmt.Errorf("%w: %d", ErrStatus, resp.StatusCode)
	}
	return ParseQuote(raw)
}

// Static is a configured fallback route.
type Static struct {
	TokenIn  common.Address
	TokenOut common.Address
	Encoding Encoding
	Path     []byte
}

// Quoter abstracts the Trading API client for tests.
type Quoter interface {
	Quote(ctx context.Context, r QuoteRequest) (Quote, error)
}

// Resolver lists route candidates: the API route first (when an API key is configured and the route converts), then
// static routes for the pair.
type Resolver struct {
	ChainID uint64
	API     Quoter // nil when no API key is configured
	Static  []Static
}

// Candidates returns route candidates and non-fatal notes, for example why the API route was skipped.
func (r *Resolver) Candidates(ctx context.Context, tokenIn, tokenOut common.Address, amountIn *big.Int, swapper common.Address) ([]Candidate, []string) {
	var out []Candidate
	var notes []string
	if r.API != nil {
		q, err := r.API.Quote(ctx, QuoteRequest{ChainID: r.ChainID, TokenIn: tokenIn, TokenOut: tokenOut, Amount: amountIn, Swapper: swapper})
		if err != nil {
			notes = append(notes, "uniswap api: "+err.Error())
		} else if p, err := V3Path(q, tokenIn, tokenOut); err != nil {
			notes = append(notes, "uniswap api: "+err.Error())
		} else {
			out = append(out, newCandidate(SourceUniswapAPI, EncodingV3Path, p, q.AmountOut()))
		}
	} else {
		notes = append(notes, "uniswap api: no API key, using static routes")
	}
	for _, s := range r.Static {
		if s.TokenIn != tokenIn || s.TokenOut != tokenOut {
			continue
		}
		if err := s.Encoding.Validate(s.Path, tokenIn, tokenOut); err != nil {
			notes = append(notes, "static route skipped: "+err.Error())
			continue
		}
		dup := false
		for _, c := range out {
			if bytes.Equal(c.Path, s.Path) {
				dup = true
			}
		}
		if !dup {
			out = append(out, newCandidate(SourceStatic, s.Encoding, s.Path, nil))
		}
	}
	return out, notes
}

func newCandidate(src string, enc Encoding, p []byte, adv *big.Int) Candidate {
	return Candidate{Source: src, Encoding: enc, Path: p, PathHex: "0x" + common.Bytes2Hex(p), Hash: Hash(p), AdvisoryAmountOut: adv}
}

// V3PathConnects reports whether a packed v3 path is well formed and starts and ends at the given tokens.
func V3PathConnects(p []byte, tokenIn, tokenOut common.Address) bool {
	return EncodingV3Path.Validate(p, tokenIn, tokenOut) == nil
}
