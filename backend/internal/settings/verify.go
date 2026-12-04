package settings

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// Record statuses.
const (
	StatusValid   = "valid"
	StatusInvalid = "invalid"
)

// Record is one settings transaction as the indexer serves it from GET /v1/vaults/{vault}/settings.
type Record struct {
	// Farmhand is empty when the document could not be read or names no known Farmhand.
	Farmhand string `json:"farmhand"`
	Status   string `json:"status"`
	// Error is the first failure's code when Status is invalid: a decode, binding, schema, or rule code.
	Error  string  `json:"error,omitempty"`
	Issues []Issue `json:"issues,omitempty"`
	// SettingsHash is keccak256 of SettingsJSON, or nil when no canonical JSON could be read.
	SettingsHash *common.Hash `json:"settingsHash"`
	// SettingsJSON is the canonical JSON exactly as carried in the suffix. Settings is the same document as an object.
	SettingsJSON string          `json:"settingsJson,omitempty"`
	Settings     json.RawMessage `json:"settings,omitempty"`
	TxHash       common.Hash     `json:"txHash"`
	Block        uint64          `json:"block"`
	BlockTime    uint64          `json:"blockTime"`
	TxIndex      uint            `json:"txIndex"`
	From         common.Address  `json:"from"`
}

// VaultSettings is the body of GET /v1/vaults/{vault}/settings. Current holds the latest valid record per Farmhand;
// History holds every settings transaction in chain order, valid or not.
type VaultSettings struct {
	ChainID uint64            `json:"chainId"`
	Vault   common.Address    `json:"vault"`
	Current map[string]Record `json:"current"`
	History []Record          `json:"history"`
}

// Chain is the chain access LoadAndVerify needs. EthChain implements it.
type Chain interface {
	ChainID(ctx context.Context) (uint64, error)
	Transaction(ctx context.Context, hash common.Hash) (Tx, error)
	Owner(ctx context.Context, vault common.Address) (common.Address, error)
	// Permit returns the Farmhand operator's grants on vault and the stable's decimals, at the latest block.
	Permit(ctx context.Context, vault, stable common.Address) (*Permit, error)
}

// Indexer serves a vault's settings records. IndexerClient implements it over HTTP.
type Indexer interface {
	VaultSettings(ctx context.Context, vault common.Address) (VaultSettings, error)
}

// HoldCode is the hold reason a runner reports when settings cannot be verified.
const HoldCode = "settings-unverified"

// Reasons for UnverifiedError, besides the decode, binding, schema, and rule codes.
const (
	ReasonIndexerUnreachable = "indexer-unreachable"
	ReasonChainUnreadable    = "chain-unreadable"
	ReasonMissing            = "settings-missing"
	ReasonIndexerMismatch    = "indexer-mismatch"
	ReasonFarmhandMismatch   = "farmhand-mismatch"
	// ReasonNewerInvalid means the owner sent a later settings transaction for the Farmhand that is invalid. The
	// owner meant to change the routine, so the runner holds instead of running the older settings.
	ReasonNewerInvalid = "newer-settings-invalid"
)

// UnverifiedError means the runner must hold with HoldCode. Reason is a code from this package. Transient is true
// when the indexer or the chain could not be read, so a retry may succeed without any owner action.
type UnverifiedError struct {
	Reason    string
	Transient bool
	Err       error
}

func (e *UnverifiedError) Error() string {
	if e.Err != nil {
		return fmt.Sprintf("%s: %s: %v", HoldCode, e.Reason, e.Err)
	}
	return HoldCode + ": " + e.Reason
}

func (e *UnverifiedError) Unwrap() error { return e.Err }

func unverified(reason string, err error) error { return &UnverifiedError{Reason: reason, Err: err} }

func transient(reason string, err error) error {
	return &UnverifiedError{Reason: reason, Transient: true, Err: err}
}

// LoadAndVerify loads the current settings for farmhand on vault from the indexer and re-verifies them against the
// chain: it fetches the transaction and its receipt, checks that the vault's current owner sent it to the vault and
// that it emitted an owner-only event, re-decodes the suffix, requires the same canonical bytes, hash, and block as
// the indexer served, and re-validates the document against the schema, the rules, and the live permit of the chain
// operator's grants. It returns the settings and their settingsHash, which goes into paramsHash and every signed
// report.
//
// Every failure is an *UnverifiedError: the runner holds with HoldCode and never falls back to older settings. It also
// holds when the owner sent a later settings transaction for this Farmhand that is invalid (ReasonNewerInvalid): the
// indexer keeps the older settings current, but the owner meant to change them.
//
// The indexer chooses which transaction is current. A withholding indexer can serve an older owner-signed document;
// it cannot serve one the owner never signed, and the permit still bounds every trade.
func LoadAndVerify(ctx context.Context, chain Chain, indexer Indexer, v common.Address, farmhand string) (Settings, common.Hash, error) {
	vs, err := indexer.VaultSettings(ctx, v)
	if err != nil {
		return Settings{}, common.Hash{}, transient(ReasonIndexerUnreachable, err)
	}
	rec, ok := vs.Current[farmhand]
	if !ok {
		return Settings{}, common.Hash{}, unverified(ReasonMissing, nil)
	}
	if vs.Vault != v || rec.Status != StatusValid || rec.Farmhand != farmhand || rec.SettingsHash == nil {
		return Settings{}, common.Hash{}, unverified(ReasonIndexerMismatch, errors.New("indexer record does not describe valid settings for this vault and Farmhand"))
	}
	if newerInvalid(vs.History, rec) {
		return Settings{}, common.Hash{}, unverified(ReasonNewerInvalid, nil)
	}
	chainID, err := chain.ChainID(ctx)
	if err != nil {
		return Settings{}, common.Hash{}, transient(ReasonChainUnreadable, err)
	}
	if chainID != vs.ChainID {
		return Settings{}, common.Hash{}, unverified(CodeChainMismatch, errors.New("indexer serves another chain"))
	}
	tx, err := chain.Transaction(ctx, rec.TxHash)
	if err != nil {
		return Settings{}, common.Hash{}, transient(ReasonChainUnreadable, err)
	}
	if tx.Block != rec.Block {
		return Settings{}, common.Hash{}, unverified(ReasonIndexerMismatch, errors.New("transaction block differs from the indexer's"))
	}
	owner, err := chain.Owner(ctx, v)
	if err != nil {
		return Settings{}, common.Hash{}, transient(ReasonChainUnreadable, err)
	}
	if err := Bind(tx, v, owner); err != nil {
		return Settings{}, common.Hash{}, unverified(CodeOf(err), err)
	}
	canonical, err := FromCalldata(tx.Input)
	if err != nil {
		return Settings{}, common.Hash{}, unverified(CodeOf(err), err)
	}
	if !bytes.Equal(canonical, []byte(rec.SettingsJSON)) || Hash(canonical) != *rec.SettingsHash {
		return Settings{}, common.Hash{}, unverified(ReasonIndexerMismatch, errors.New("chain settings differ from the indexer's"))
	}
	head, issues, err := Check(canonical, nil)
	if err != nil {
		return Settings{}, common.Hash{}, unverified(CodeOf(err), err)
	}
	if len(issues) > 0 {
		return Settings{}, common.Hash{}, unverified(issues[0].Code, fmt.Errorf("at %s", issues[0].Path))
	}
	if head.Farmhand != farmhand {
		return Settings{}, common.Hash{}, unverified(ReasonFarmhandMismatch, nil)
	}
	permit, err := chain.Permit(ctx, v, common.HexToAddress(stableOf(head)))
	if err != nil {
		return Settings{}, common.Hash{}, transient(ReasonChainUnreadable, err)
	}
	s, issues, err := Check(canonical, permit)
	if err != nil {
		return Settings{}, common.Hash{}, unverified(CodeOf(err), err)
	}
	if len(issues) > 0 {
		return Settings{}, common.Hash{}, unverified(issues[0].Code, fmt.Errorf("at %s", issues[0].Path))
	}
	return s, s.Hash, nil
}

// newerInvalid reports whether history has an invalid record for cur's Farmhand after cur whose binding passed, so
// the owner sent it. Records that failed the binding were not owner-authorized and are ignored, as are records whose
// Farmhand could not be read.
func newerInvalid(history []Record, cur Record) bool {
	for _, r := range history {
		if r.Farmhand != cur.Farmhand || r.Status != StatusInvalid {
			continue
		}
		switch r.Error {
		case CodeTxFailed, CodeWrongTarget, CodeNotOwner, CodeNoOwnerEvent:
			continue
		}
		if r.Block > cur.Block || (r.Block == cur.Block && r.TxIndex > cur.TxIndex) {
			return true
		}
	}
	return false
}

func stableOf(s Settings) string {
	switch {
	case s.TrenchDigger != nil:
		return s.TrenchDigger.Stable
	case s.Balancer != nil:
		return s.Balancer.Stable
	case s.Weathervane != nil:
		return s.Weathervane.Stable
	}
	return ""
}

// MaxResponseBytes bounds an indexer settings response. A record is at most about 10 KB (the canonical JSON twice
// plus metadata), so this leaves room for hundreds of updates per vault.
const MaxResponseBytes = 8 << 20

// IndexerClient reads settings from the indexer's public read API.
type IndexerClient struct {
	// BaseURL is the read API origin, such as https://indexer.example, without a trailing path.
	BaseURL string
	HTTP    *http.Client
}

// VaultSettings fetches GET {BaseURL}/v1/vaults/{vault}/settings.
func (c IndexerClient) VaultSettings(ctx context.Context, v common.Address) (VaultSettings, error) {
	hc := c.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	u, err := url.JoinPath(strings.TrimRight(c.BaseURL, "/"), "v1", "vaults", strings.ToLower(v.Hex()), "settings")
	if err != nil {
		return VaultSettings{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return VaultSettings{}, err
	}
	resp, err := hc.Do(req)
	if err != nil {
		return VaultSettings{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return VaultSettings{}, fmt.Errorf("indexer answered %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, MaxResponseBytes+1))
	if err != nil {
		return VaultSettings{}, err
	}
	if len(body) > MaxResponseBytes {
		return VaultSettings{}, errors.New("indexer response too large")
	}
	var vs VaultSettings
	if err := json.Unmarshal(body, &vs); err != nil {
		return VaultSettings{}, fmt.Errorf("indexer response: %w", err)
	}
	return vs, nil
}

func stringsReader(s string) io.Reader { return strings.NewReader(s) }
