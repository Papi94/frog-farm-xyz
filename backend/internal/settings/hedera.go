package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// Hedera reports a transaction's sender, through the JSON-RPC relay and the mirror node, either as the account's EVM
// alias or as its long-zero address: 12 zero bytes, then the account number as 8 big-endian bytes (shard and realm
// 0). The vault's owner() is the alias. On Hedera chains only, a long-zero sender whose account the mirror node
// resolves to an evm_address equal to owner(), byte for byte, counts as the owner. Every other case is not-owner.

// Hedera chain IDs.
const (
	ChainHederaMainnet = 295
	ChainHederaTestnet = 296
)

// IsHedera reports whether chainID is Hedera mainnet or testnet, the only chains where long-zero senders are
// resolved.
func IsHedera(chainID uint64) bool {
	return chainID == ChainHederaMainnet || chainID == ChainHederaTestnet
}

// DefaultMirrorURL is the public mirror node for a Hedera chain, or "" for any other chain.
func DefaultMirrorURL(chainID uint64) string {
	switch chainID {
	case ChainHederaMainnet:
		return "https://mainnet-public.mirrornode.hedera.com"
	case ChainHederaTestnet:
		return "https://testnet.mirrornode.hedera.com"
	}
	return ""
}

// LongZeroAccount returns the account number of a long-zero address: 12 zero bytes and a non-zero 8-byte number.
func LongZeroAccount(a common.Address) (uint64, bool) {
	for _, b := range a[:12] {
		if b != 0 {
			return 0, false
		}
	}
	var n uint64
	for _, b := range a[12:] {
		n = n<<8 | uint64(b)
	}
	return n, n != 0
}

// AccountResolver maps a Hedera account number (shard 0, realm 0) to its EVM address. MirrorClient implements it.
type AccountResolver interface {
	// AccountEVMAddress returns the account's evm_address. ErrAccountUnresolved means the mirror node answered and
	// the account has no usable evm_address; any other error means it could not be asked, which may pass.
	AccountEVMAddress(ctx context.Context, accountNum uint64) (common.Address, error)
}

// ErrAccountUnresolved means the mirror node answered, but not with an evm_address for the account.
var ErrAccountUnresolved = errors.New("mirror node: account has no evm_address")

// ResolveSender sets tx.FromEVM when tx.From is a long-zero address on a Hedera chain and differs from owner (pass
// the zero address to resolve regardless of the owner, as the indexer does before it knows the owner at that
// block). It never changes tx.From and never runs on other chains. An account the mirror node does not resolve
// leaves FromEVM nil, so Bind fails with not-owner. An error means the mirror node could not be asked; the caller
// holds and tries again later rather than recording a permanent result.
func ResolveSender(ctx context.Context, chainID uint64, tx *Tx, owner common.Address, r AccountResolver) error {
	tx.FromEVM = nil
	if !IsHedera(chainID) || (owner != (common.Address{}) && tx.From == owner) {
		return nil
	}
	num, ok := LongZeroAccount(tx.From)
	if !ok {
		return nil
	}
	if r == nil {
		return errors.New("mirror node: no resolver configured for a long-zero sender")
	}
	evm, err := r.AccountEVMAddress(ctx, num)
	if errors.Is(err, ErrAccountUnresolved) {
		return nil
	}
	if err != nil {
		return err
	}
	tx.FromEVM = &evm
	return nil
}

// MirrorClient resolves accounts through a Hedera mirror node's REST API, GET /api/v1/accounts/0.0.{num}. Resolved
// addresses are cached: an account's evm_address never changes.
type MirrorClient struct {
	// BaseURL is the mirror node origin, such as https://testnet.mirrornode.hedera.com.
	BaseURL string
	HTTP    *http.Client

	mu    sync.Mutex
	cache map[uint64]common.Address
}

// NewMirrorClient returns a client for baseURL, or for the chain's default mirror node when baseURL is empty. It
// returns nil for a chain that is not Hedera and has no baseURL.
func NewMirrorClient(chainID uint64, baseURL string) *MirrorClient {
	if baseURL == "" {
		baseURL = DefaultMirrorURL(chainID)
	}
	if baseURL == "" {
		return nil
	}
	return &MirrorClient{BaseURL: strings.TrimRight(baseURL, "/")}
}

// Mirror response bounds.
const (
	maxMirrorBytes = 256 << 10
	mirrorTimeout  = 10 * time.Second
)

var evmAddressPattern = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)

// AccountEVMAddress fetches the account and returns its evm_address. It requires a 200 answer whose account is
// exactly "0.0.{num}" and whose evm_address is 0x and 40 hex digits; a 404 or 400, a missing or malformed field, or
// another account is ErrAccountUnresolved. Transport errors, timeouts, 429, and 5xx are returned as they are, for a
// retry.
func (c *MirrorClient) AccountEVMAddress(ctx context.Context, num uint64) (common.Address, error) {
	c.mu.Lock()
	if a, ok := c.cache[num]; ok {
		c.mu.Unlock()
		return a, nil
	}
	c.mu.Unlock()
	hc := c.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: mirrorTimeout, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	}
	id := "0.0." + strconv.FormatUint(num, 10)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/api/v1/accounts/"+id, nil)
	if err != nil {
		return common.Address{}, err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := hc.Do(req)
	if err != nil {
		return common.Address{}, fmt.Errorf("mirror node unreachable: %w", err)
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusOK:
	case resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500:
		return common.Address{}, fmt.Errorf("mirror node answered %d", resp.StatusCode)
	default:
		return common.Address{}, fmt.Errorf("%w (HTTP %d)", ErrAccountUnresolved, resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxMirrorBytes+1))
	if err != nil {
		return common.Address{}, fmt.Errorf("mirror node read: %w", err)
	}
	if len(body) > maxMirrorBytes {
		return common.Address{}, fmt.Errorf("%w (response too large)", ErrAccountUnresolved)
	}
	var acct struct {
		Account    string `json:"account"`
		EVMAddress string `json:"evm_address"`
	}
	if err := json.Unmarshal(body, &acct); err != nil || acct.Account != id || !evmAddressPattern.MatchString(acct.EVMAddress) {
		return common.Address{}, ErrAccountUnresolved
	}
	a := common.HexToAddress(acct.EVMAddress)
	c.mu.Lock()
	if c.cache == nil {
		c.cache = map[uint64]common.Address{}
	}
	c.cache[num] = a
	c.mu.Unlock()
	return a, nil
}

// CheckMirrorURL accepts a mirror node origin for a Hedera chain: https, or http on a loopback host for tests, with
// no credentials, path, query, or fragment. Other chains take none.
func CheckMirrorURL(chainID uint64, raw string) error {
	if !IsHedera(chainID) {
		return fmt.Errorf("mirrorUrl applies only to Hedera chains (%d, %d)", ChainHederaMainnet, ChainHederaTestnet)
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.Opaque != "" {
		return errors.New("mirrorUrl is not a valid URL")
	}
	if u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return errors.New("mirrorUrl must be an origin without credentials, a path, a query, or a fragment")
	}
	switch u.Scheme {
	case "https":
		return nil
	case "http":
		if h := u.Hostname(); h == "localhost" || h == "127.0.0.1" || h == "::1" {
			return nil
		}
	}
	return errors.New("mirrorUrl must use https")
}
