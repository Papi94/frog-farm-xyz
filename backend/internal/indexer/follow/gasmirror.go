package follow

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// HederaFees reads charged transaction fees from a Hedera mirror node's REST API:
//
//   - GET /api/v1/contracts/results/{txHash}: the EVM transaction's consensus timestamp, sender, value, and block;
//   - GET /api/v1/transactions?timestamp={ts}: the transaction at that timestamp, with charged_tx_fee and its HBAR
//     transfers;
//   - GET /api/v1/accounts/{evmAddress}: the sender's account when the contract result names it by alias.
//
// A 404 is transient (the mirror node lags consensus by seconds), as are transport errors, 429, and 5xx. An answer
// that is not the expected shape is errMirrorAnswer.
type HederaFees struct {
	// BaseURL is the mirror node origin, such as https://testnet.mirrornode.hedera.com.
	BaseURL string
	HTTP    *http.Client
}

// NewHederaFees returns a client for baseURL, or for the chain's public mirror node when baseURL is empty. It
// returns nil for a chain that is not Hedera.
func NewHederaFees(chainID uint64, baseURL string) *HederaFees {
	if !settings.IsHedera(chainID) {
		return nil
	}
	if baseURL == "" {
		baseURL = settings.DefaultMirrorURL(chainID)
	}
	return &HederaFees{BaseURL: strings.TrimRight(baseURL, "/")}
}

// Mirror read bounds. A contract result carries the call's logs and state changes, so its cap is generous.
const (
	maxGasMirrorBytes = 2 << 20
	gasMirrorTimeout  = 15 * time.Second
)

// errMirrorAnswer is a mirror answer that is not the expected shape.
var errMirrorAnswer = errors.New("mirror node: unexpected answer")

// ContractResult is the part of a mirror contract result the fee needs. Amount is the HBAR value sent, in tinybars;
// the mirror node serves null for some results, which reads as 0. That never hides a value: the fee is attributed
// only when the sender's debit is exactly the charged fee plus Amount, so a value it left out makes the fee
// unresolved.
type ContractResult struct {
	Hash        common.Hash
	BlockNumber uint64
	BlockHash   string
	Result      string
	From        common.Address
	Amount      *big.Int
	Timestamp   string
}

// blockHashMatches compares the mirror's block hash, which on Hedera is 48 bytes, with the relay's 32-byte one: the
// relay serves its first 32 bytes.
func (c ContractResult) blockHashMatches(h common.Hash) bool {
	want := strings.ToLower(h.Hex())
	got := strings.ToLower(c.BlockHash)
	return len(got) >= len(want) && got[:len(want)] == want
}

// MirrorTransfer is one HBAR transfer of a mirror transaction, in tinybars.
type MirrorTransfer struct {
	Account string
	Amount  *big.Int
}

// MirrorTransaction is the part of a mirror transaction the fee needs.
type MirrorTransaction struct {
	Name         string
	Result       string
	ChargedTxFee *big.Int
	Transfers    []MirrorTransfer
}

var (
	timestampPattern = regexp.MustCompile(`^[0-9]{1,12}\.[0-9]{9}$`)
	accountPattern   = regexp.MustCompile(`^0\.0\.([0-9]{1,19})$`)
	hexAddrPattern   = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	hexHashPattern   = regexp.MustCompile(`^0x[0-9a-fA-F]{64}$`)
)

// intNumber parses a JSON number that must be an integer, and non-negative unless signed.
func intNumber(n json.Number, signed bool) (*big.Int, bool) {
	s := n.String()
	if s == "" || strings.ContainsAny(s, ".eE+") || (!signed && strings.HasPrefix(s, "-")) {
		return nil, false
	}
	v, ok := new(big.Int).SetString(s, 10)
	return v, ok
}

// ContractResult fetches the contract result of an EVM transaction hash.
func (c *HederaFees) ContractResult(ctx context.Context, h common.Hash) (ContractResult, error) {
	var doc struct {
		Hash        string      `json:"hash"`
		BlockNumber json.Number `json:"block_number"`
		BlockHash   string      `json:"block_hash"`
		Result      string      `json:"result"`
		From        string      `json:"from"`
		Amount      json.Number `json:"amount"`
		Timestamp   string      `json:"timestamp"`
	}
	if err := c.get(ctx, "/api/v1/contracts/results/"+strings.ToLower(h.Hex()), &doc); err != nil {
		return ContractResult{}, err
	}
	block, okB := intNumber(doc.BlockNumber, false)
	amount, okA := intNumber(doc.Amount, false)
	if doc.Amount == "" {
		amount, okA = new(big.Int), true
	}
	if !okB || !block.IsUint64() || !okA || !hexHashPattern.MatchString(doc.Hash) || !hexAddrPattern.MatchString(doc.From) ||
		!timestampPattern.MatchString(doc.Timestamp) || doc.Result == "" {
		return ContractResult{}, errMirrorAnswer
	}
	return ContractResult{Hash: common.HexToHash(doc.Hash), BlockNumber: block.Uint64(), BlockHash: doc.BlockHash,
		Result: doc.Result, From: common.HexToAddress(doc.From), Amount: amount, Timestamp: doc.Timestamp}, nil
}

// Transaction fetches the one transaction at a consensus timestamp.
func (c *HederaFees) Transaction(ctx context.Context, ts string) (MirrorTransaction, error) {
	if !timestampPattern.MatchString(ts) {
		return MirrorTransaction{}, errMirrorAnswer
	}
	var doc struct {
		Transactions []struct {
			ConsensusTimestamp string      `json:"consensus_timestamp"`
			Name               string      `json:"name"`
			Result             string      `json:"result"`
			ChargedTxFee       json.Number `json:"charged_tx_fee"`
			Transfers          []struct {
				Account string      `json:"account"`
				Amount  json.Number `json:"amount"`
			} `json:"transfers"`
		} `json:"transactions"`
	}
	if err := c.get(ctx, "/api/v1/transactions?timestamp="+url.QueryEscape(ts), &doc); err != nil {
		return MirrorTransaction{}, err
	}
	var out *MirrorTransaction
	for _, t := range doc.Transactions {
		if t.ConsensusTimestamp != ts {
			continue
		}
		if out != nil {
			return MirrorTransaction{}, errMirrorAnswer
		}
		fee, ok := intNumber(t.ChargedTxFee, false)
		if !ok {
			return MirrorTransaction{}, errMirrorAnswer
		}
		m := MirrorTransaction{Name: t.Name, Result: t.Result, ChargedTxFee: fee}
		for _, tr := range t.Transfers {
			amt, ok := intNumber(tr.Amount, true)
			if !ok || !accountPattern.MatchString(tr.Account) {
				return MirrorTransaction{}, errMirrorAnswer
			}
			m.Transfers = append(m.Transfers, MirrorTransfer{Account: tr.Account, Amount: amt})
		}
		out = &m
	}
	if out == nil {
		// The contract result is there but not its transaction: the mirror node is still importing it.
		return MirrorTransaction{}, errors.New("mirror node: transaction not imported yet")
	}
	return *out, nil
}

// AccountNum resolves an EVM address to its account number (shard 0, realm 0).
func (c *HederaFees) AccountNum(ctx context.Context, a common.Address) (uint64, error) {
	var doc struct {
		Account string `json:"account"`
	}
	if err := c.get(ctx, "/api/v1/accounts/"+strings.ToLower(a.Hex()), &doc); err != nil {
		return 0, err
	}
	m := accountPattern.FindStringSubmatch(doc.Account)
	if m == nil {
		return 0, errMirrorAnswer
	}
	n, err := strconv.ParseUint(m[1], 10, 64)
	if err != nil {
		return 0, errMirrorAnswer
	}
	return n, nil
}

// AccountAlias returns an account's EVM alias, or found false when it has none (an ED25519 account).
func (c *HederaFees) AccountAlias(ctx context.Context, num uint64) (common.Address, bool, error) {
	id := "0.0." + strconv.FormatUint(num, 10)
	var doc struct {
		Account    string  `json:"account"`
		EVMAddress *string `json:"evm_address"`
	}
	if err := c.get(ctx, "/api/v1/accounts/"+id, &doc); err != nil {
		return common.Address{}, false, err
	}
	if doc.Account != id {
		return common.Address{}, false, errMirrorAnswer
	}
	if doc.EVMAddress == nil || *doc.EVMAddress == "" {
		return common.Address{}, false, nil
	}
	if !hexAddrPattern.MatchString(*doc.EVMAddress) {
		return common.Address{}, false, errMirrorAnswer
	}
	a := common.HexToAddress(*doc.EVMAddress)
	if n, long := settings.LongZeroAccount(a); long && n == num {
		return common.Address{}, false, nil // the mirror's own long-zero form: no alias
	}
	return a, true, nil
}

// get fetches path and decodes the JSON body into out, keeping numbers exact.
func (c *HederaFees) get(ctx context.Context, path string, out any) error {
	hc := c.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: gasMirrorTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := hc.Do(req)
	if err != nil {
		return fmt.Errorf("mirror node unreachable: %w", err)
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusOK:
	case resp.StatusCode == http.StatusNotFound, resp.StatusCode == http.StatusTooManyRequests, resp.StatusCode >= 500:
		return fmt.Errorf("mirror node answered %d", resp.StatusCode)
	default:
		return fmt.Errorf("%w (HTTP %d)", errMirrorAnswer, resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxGasMirrorBytes+1))
	if err != nil {
		return fmt.Errorf("mirror node read: %w", err)
	}
	if len(body) > maxGasMirrorBytes {
		return fmt.Errorf("%w (response too large)", errMirrorAnswer)
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	if err := dec.Decode(out); err != nil {
		return errMirrorAnswer
	}
	return nil
}
