package settings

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
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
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
	// Index is the record's position in the vault's history, so a reader can page from it.
	Index int `json:"index"`
}

// VaultSettings is the body of GET /v1/vaults/{vault}/settings. Current holds the latest valid record per Farmhand.
// History is one page of every settings transaction in chain order, valid or not: HistoryTotal records in all, this
// page starting at HistoryOffset, and NextOffset null on the last page.
type VaultSettings struct {
	ChainID       uint64            `json:"chainId"`
	Vault         common.Address    `json:"vault"`
	Current       map[string]Record `json:"current"`
	History       []Record          `json:"history"`
	HistoryTotal  int               `json:"historyTotal"`
	HistoryOffset int               `json:"historyOffset"`
	NextOffset    *int              `json:"nextOffset"`
}

// History page sizes for GET /v1/vaults/{vault}/settings.
const (
	DefaultHistoryPage = 50
	MaxHistoryPage     = 200
	// MaxHistoryPages bounds how many pages LoadAndVerify reads after the current record.
	MaxHistoryPages = 50
)

// Chain is the chain access LoadAndVerify needs. EthChain implements it.
type Chain interface {
	ChainID(ctx context.Context) (uint64, error)
	Transaction(ctx context.Context, hash common.Hash) (Tx, error)
	Owner(ctx context.Context, vault common.Address) (common.Address, error)
	// OperatorAddress is the Farmhand's operator. Only its grants form the permit.
	OperatorAddress() common.Address
	// Permit reads, at one block, the decimals of tokens[0] (the stable), the vault's settings and feed answer for
	// every token, and the given grants, keeping only the operator's.
	Permit(ctx context.Context, vault common.Address, tokens []common.Address, grantIDs []*big.Int) (*Permit, error)
}

// Indexer serves a vault's settings records and grant IDs. IndexerClient implements it over HTTP.
type Indexer interface {
	// VaultSettings returns the current records and one page of history.
	VaultSettings(ctx context.Context, vault common.Address, offset, limit int) (VaultSettings, error)
	// OperatorGrantIDs returns the IDs of the vault's grants to operator. The chain is read for each one, so a wrong
	// list can only remove grants, which makes the permit rules hold.
	OperatorGrantIDs(ctx context.Context, vault, operator common.Address) ([]*big.Int, error)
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
	// ReasonHistoryTooLong means more than MaxHistoryPages pages of history follow the current record.
	ReasonHistoryTooLong = "history-too-long"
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
	ver, err := Verify(ctx, chain, indexer, v, farmhand)
	if err != nil {
		return Settings{}, common.Hash{}, err
	}
	return ver.Settings, ver.Settings.Hash, nil
}

// Verified is what Verify checked: the settings, the indexer record it served, the mined transaction and receipt that
// carry them, and the permit read at one block that the settings were validated against. A runner takes the grant IDs
// it trades from Tx (GrantsCreated) and checks them against Permit.
type Verified struct {
	Settings Settings
	Record   Record
	Tx       Tx
	Permit   *Permit
	// ChainID and Owner are the chain and the vault's current owner the binding was checked against.
	ChainID uint64
	Owner   common.Address
}

// Verify is LoadAndVerify returning everything it checked. Every failure is an *UnverifiedError.
func Verify(ctx context.Context, chain Chain, indexer Indexer, v common.Address, farmhand string) (Verified, error) {
	vs, err := indexer.VaultSettings(ctx, v, 0, 1)
	if err != nil {
		return Verified{}, transient(ReasonIndexerUnreachable, err)
	}
	rec, ok := vs.Current[farmhand]
	if !ok {
		return Verified{}, unverified(ReasonMissing, nil)
	}
	if vs.Vault != v || rec.Status != StatusValid || rec.Farmhand != farmhand || rec.SettingsHash == nil {
		return Verified{}, unverified(ReasonIndexerMismatch, errors.New("indexer record does not describe valid settings for this vault and Farmhand"))
	}
	if err := checkNewer(ctx, indexer, v, rec); err != nil {
		return Verified{}, err
	}
	chainID, err := chain.ChainID(ctx)
	if err != nil {
		return Verified{}, transient(ReasonChainUnreadable, err)
	}
	if chainID != vs.ChainID {
		return Verified{}, unverified(CodeChainMismatch, errors.New("indexer serves another chain"))
	}
	tx, err := chain.Transaction(ctx, rec.TxHash)
	if err != nil {
		return Verified{}, transient(ReasonChainUnreadable, err)
	}
	if tx.Block != rec.Block {
		return Verified{}, unverified(ReasonIndexerMismatch, errors.New("transaction block differs from the indexer's"))
	}
	owner, err := chain.Owner(ctx, v)
	if err != nil {
		return Verified{}, transient(ReasonChainUnreadable, err)
	}
	// On Hedera a sender may be reported as its long-zero address. Without a resolver, or with one that cannot reach
	// the mirror node, the sender stays unresolved and Bind fails with not-owner; an unreachable mirror node is a
	// transient hold, not a verdict.
	var accounts AccountResolver
	if r, ok := chain.(AccountResolver); ok {
		accounts = r
	}
	if err := ResolveSender(ctx, chainID, &tx, owner, accounts); err != nil {
		return Verified{}, &UnverifiedError{Reason: CodeNotOwner, Transient: true, Err: err}
	}
	if err := Bind(tx, v, owner); err != nil {
		return Verified{}, unverified(CodeOf(err), err)
	}
	canonical, err := FromCalldata(tx.Input)
	if err != nil {
		return Verified{}, unverified(CodeOf(err), err)
	}
	if !bytes.Equal(canonical, []byte(rec.SettingsJSON)) || Hash(canonical) != *rec.SettingsHash {
		return Verified{}, unverified(ReasonIndexerMismatch, errors.New("chain settings differ from the indexer's"))
	}
	head, issues, err := Check(canonical, nil)
	if err != nil {
		return Verified{}, unverified(CodeOf(err), err)
	}
	if len(issues) > 0 {
		return Verified{}, unverified(issues[0].Code, fmt.Errorf("at %s", issues[0].Path))
	}
	if head.Farmhand != farmhand {
		return Verified{}, unverified(ReasonFarmhandMismatch, nil)
	}
	grantIDs, err := indexer.OperatorGrantIDs(ctx, v, chain.OperatorAddress())
	if err != nil {
		return Verified{}, transient(ReasonIndexerUnreachable, err)
	}
	permit, err := chain.Permit(ctx, v, tokensOf(head), grantIDs)
	if err != nil {
		return Verified{}, transient(ReasonChainUnreadable, err)
	}
	s, issues, err := Check(canonical, permit)
	if err != nil {
		return Verified{}, unverified(CodeOf(err), err)
	}
	if len(issues) > 0 {
		return Verified{}, unverified(issues[0].Code, fmt.Errorf("at %s", issues[0].Path))
	}
	return Verified{Settings: s, Record: rec, Tx: tx, Permit: permit, ChainID: chainID, Owner: owner}, nil
}

// TxSource fetches mined transactions with their receipts. Chain satisfies it; a runner may put a cache in front.
type TxSource interface {
	Transaction(ctx context.Context, hash common.Hash) (Tx, error)
}

// HireGrants returns the grants to operator that the Farmhand's own settings transactions on v created: the verified
// current one, and every earlier record of the vault's settings history for the same Farmhand whose binding the
// indexer accepted. Each earlier transaction is fetched from the chain again and counts only if it is in the
// indexer's block, passes Bind against the current owner (resolving a Hedera long-zero sender as Verify does), and
// carries a suffix for the same Farmhand; otherwise it is skipped, so a wrong history can only remove grants. A grant
// is created in exactly one transaction, which carries one Farmhand's settings, so no two Farmhands ever share one.
//
// A runner must trade a Farmhand only on these grants: never on a grant another Farmhand's hire, or settings that are
// unverified or unsupported, created.
//
// An earlier transaction that cannot be used is skipped and listed with a typed reason (the Skip* codes): one the RPC
// cannot serve now, one in another block, one whose Hedera sender cannot be resolved now, one that does not bind to
// the current owner, or one without a suffix for this Farmhand. Skipping can only remove grants, so a history the
// chain cannot fully serve never holds the Farmhand; it trades on the rest, and the skipped grants return once the
// transaction can be read. Only the indexer history itself is required: failing to read it is a transient
// *UnverifiedError, as for the current settings transaction in Verify.
func HireGrants(ctx context.Context, chain Chain, txs TxSource, indexer Indexer, v, operator common.Address, ver Verified) ([]*big.Int, []HireSkip, error) {
	farmhand := ver.Settings.Farmhand
	var resolver AccountResolver
	if r, ok := chain.(AccountResolver); ok {
		resolver = r
	}
	seen := map[string]bool{}
	var out []*big.Int
	add := func(tx Tx) {
		for _, id := range GrantsCreated(tx, v, operator) {
			if !seen[id.String()] {
				seen[id.String()] = true
				out = append(out, id)
			}
		}
	}
	add(ver.Tx)
	var skips []HireSkip
	skip := func(h common.Hash, reason string) { skips = append(skips, HireSkip{TxHash: h, Reason: reason}) }
	off := 0
	for range MaxHistoryPages {
		page, err := indexer.VaultSettings(ctx, v, off, MaxHistoryPage)
		if err != nil {
			return nil, nil, transient(ReasonIndexerUnreachable, err)
		}
		for i, r := range page.History {
			if r.Index != off+i {
				return nil, nil, unverified(ReasonIndexerMismatch, errors.New("history page out of order"))
			}
			if r.Farmhand != farmhand || r.TxHash == ver.Record.TxHash {
				continue
			}
			switch r.Error {
			case CodeTxFailed, CodeWrongTarget, CodeNotOwner, CodeNoOwnerEvent:
				continue
			}
			tx, err := txs.Transaction(ctx, r.TxHash)
			if err != nil {
				skip(r.TxHash, SkipTxUnavailable)
				continue
			}
			if tx.Block != r.Block {
				skip(r.TxHash, SkipTxBlockMismatch)
				continue
			}
			if err := ResolveSender(ctx, ver.ChainID, &tx, ver.Owner, resolver); err != nil {
				skip(r.TxHash, SkipSenderUnresolved)
				continue
			}
			if Bind(tx, v, ver.Owner) != nil {
				skip(r.TxHash, SkipNotOwner)
				continue
			}
			canonical, err := FromCalldata(tx.Input)
			if err != nil {
				skip(r.TxHash, SkipNotSettings)
				continue
			}
			if head, _, err := Check(canonical, nil); err != nil || head.Farmhand != farmhand {
				skip(r.TxHash, SkipNotSettings)
				continue
			}
			add(tx)
		}
		if page.NextOffset == nil {
			return out, skips, nil
		}
		if *page.NextOffset <= off {
			return nil, nil, unverified(ReasonIndexerMismatch, errors.New("history paging does not advance"))
		}
		off = *page.NextOffset
	}
	return nil, nil, unverified(ReasonHistoryTooLong, nil)
}

// HireSkip is an earlier settings transaction HireGrants did not take grants from, and why.
type HireSkip struct {
	TxHash common.Hash
	Reason string
}

// HireGrants skip reasons.
const (
	// SkipTxUnavailable: the RPC could not serve the transaction or its receipt now.
	SkipTxUnavailable = "hire-tx-unavailable"
	// SkipTxBlockMismatch: the chain has the transaction in another block than the indexer.
	SkipTxBlockMismatch = "hire-tx-block-mismatch"
	// SkipSenderUnresolved: a Hedera long-zero sender could not be resolved now (mirror node unreachable).
	SkipSenderUnresolved = "hire-sender-unresolved"
	// SkipNotOwner: the transaction does not bind to the vault's current owner.
	SkipNotOwner = "hire-not-owner"
	// SkipNotSettings: the calldata carries no settings suffix for this Farmhand.
	SkipNotSettings = "hire-not-settings"
)

// GrantsCreated returns the IDs of the grants to operator that v created in tx, from its GrantCreated events, in log
// order. A hire's settings name no grant IDs: these events are where a runner takes them from.
func GrantsCreated(tx Tx, v, operator common.Address) []*big.Int {
	ev := vault.ABI.Events["GrantCreated"]
	var out []*big.Int
	for _, l := range tx.Logs {
		if l == nil || l.Address != v || len(l.Topics) < 3 || l.Topics[0] != ev.ID {
			continue
		}
		if common.BytesToAddress(l.Topics[2].Bytes()) != operator {
			continue
		}
		out = append(out, new(big.Int).SetBytes(l.Topics[1].Bytes()))
	}
	return out
}

// Assets returns the stable and the assets the settings trade, in document order.
func (s Settings) Assets() (stable common.Address, assets []common.Address) {
	t := tokensOf(s)
	return t[0], t[1:]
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

// checkNewer pages through the history after cur and holds when the owner sent a later invalid update for cur's
// Farmhand.
func checkNewer(ctx context.Context, indexer Indexer, v common.Address, cur Record) error {
	off := cur.Index + 1
	for range MaxHistoryPages {
		page, err := indexer.VaultSettings(ctx, v, off, MaxHistoryPage)
		if err != nil {
			return transient(ReasonIndexerUnreachable, err)
		}
		for i, r := range page.History {
			if r.Index != off+i {
				return unverified(ReasonIndexerMismatch, errors.New("history page out of order"))
			}
		}
		if newerInvalid(page.History, cur) {
			return unverified(ReasonNewerInvalid, nil)
		}
		if page.NextOffset == nil {
			return nil
		}
		if *page.NextOffset <= off {
			return unverified(ReasonIndexerMismatch, errors.New("history paging does not advance"))
		}
		off = *page.NextOffset
	}
	return unverified(ReasonHistoryTooLong, nil)
}

// tokensOf returns the stable and then every asset of decoded settings.
func tokensOf(s Settings) []common.Address {
	var stable string
	var assets []string
	switch {
	case s.TrenchDigger != nil:
		stable, assets = s.TrenchDigger.Stable, s.TrenchDigger.Assets
	case s.TrenchDiggerV2 != nil:
		stable, assets = s.TrenchDiggerV2.Stable, s.TrenchDiggerV2.Assets
	case s.Balancer != nil:
		stable = s.Balancer.Stable
		for _, b := range s.Balancer.Basket {
			assets = append(assets, b.Asset)
		}
	case s.Weathervane != nil:
		stable = s.Weathervane.Stable
		for _, b := range s.Weathervane.Basket {
			assets = append(assets, b.Asset)
		}
	case s.WeathervaneV2 != nil:
		stable, assets = s.WeathervaneV2.Stable, []string{s.WeathervaneV2.Asset}
	case s.WeathervaneV3 != nil:
		stable, assets = s.WeathervaneV3.Stable, []string{s.WeathervaneV3.Asset}
	}
	out := []common.Address{common.HexToAddress(stable)}
	for _, a := range assets {
		out = append(out, common.HexToAddress(a))
	}
	return out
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

func (c IndexerClient) get(ctx context.Context, out any, query url.Values, path ...string) error {
	hc := c.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	u, err := url.JoinPath(strings.TrimRight(c.BaseURL, "/"), path...)
	if err != nil {
		return err
	}
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return &StatusError{Code: resp.StatusCode}
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, MaxResponseBytes+1))
	if err != nil {
		return err
	}
	if len(body) > MaxResponseBytes {
		return errors.New("indexer response too large")
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("indexer response: %w", err)
	}
	return nil
}

// VaultSettings fetches GET {BaseURL}/v1/vaults/{vault}/settings?offset=&limit=.
func (c IndexerClient) VaultSettings(ctx context.Context, v common.Address, offset, limit int) (VaultSettings, error) {
	var vs VaultSettings
	q := url.Values{"offset": {strconv.Itoa(offset)}, "limit": {strconv.Itoa(limit)}}
	err := c.get(ctx, &vs, q, "v1", "vaults", strings.ToLower(v.Hex()), "settings")
	return vs, err
}

// maxGrantPages bounds how many pages of 200 grants OperatorGrantIDs reads.
const maxGrantPages = 100

// OperatorGrantIDs pages through GET {BaseURL}/v1/vaults/{vault}/grants and keeps the operator's grant IDs.
func (c IndexerClient) OperatorGrantIDs(ctx context.Context, v, operator common.Address) ([]*big.Int, error) {
	var ids []*big.Int
	off := 0
	for range maxGrantPages {
		var page struct {
			Items []struct {
				GrantID  string         `json:"grantId"`
				Operator common.Address `json:"operator"`
			} `json:"items"`
			NextOffset *int `json:"nextOffset"`
		}
		q := url.Values{"offset": {strconv.Itoa(off)}, "limit": {"200"}}
		if err := c.get(ctx, &page, q, "v1", "vaults", strings.ToLower(v.Hex()), "grants"); err != nil {
			return nil, err
		}
		for _, g := range page.Items {
			if g.Operator != operator {
				continue
			}
			id, ok := new(big.Int).SetString(g.GrantID, 10)
			if !ok || id.Sign() <= 0 {
				return nil, errors.New("indexer grant ID is not a positive integer")
			}
			ids = append(ids, id)
		}
		if page.NextOffset == nil {
			return ids, nil
		}
		if *page.NextOffset <= off {
			return nil, errors.New("indexer grant paging does not advance")
		}
		off = *page.NextOffset
	}
	return nil, errors.New("too many grants on the vault")
}

// StatusError is a non-200 answer from the indexer read API.
type StatusError struct{ Code int }

func (e *StatusError) Error() string { return fmt.Sprintf("indexer answered %d", e.Code) }

// GrantAuthorization is the reporter authorization the indexer stores for a grant: the highest nonce it accepted,
// possibly a revocation (zero reporter).
type GrantAuthorization struct {
	Nonce     uint64
	Reporter  common.Address
	ExpiresAt uint64
}

// GrantAuthorization fetches GET {BaseURL}/v1/vaults/{vault}/grants/{grantId}/authorization. found is false when the
// indexer stores none for the grant, or does not know the grant yet.
func (c IndexerClient) GrantAuthorization(ctx context.Context, v common.Address, grantID *big.Int) (a GrantAuthorization, found bool, err error) {
	var body struct {
		ChainID       uint64 `json:"chainId"`
		Authorization struct {
			Vault     common.Address `json:"vault"`
			GrantID   string         `json:"grantId"`
			Reporter  common.Address `json:"reporter"`
			Nonce     string         `json:"nonce"`
			ExpiresAt string         `json:"expiresAt"`
		} `json:"authorization"`
	}
	err = c.get(ctx, &body, nil, "v1", "vaults", strings.ToLower(v.Hex()), "grants", grantID.String(), "authorization")
	var se *StatusError
	if errors.As(err, &se) && se.Code == http.StatusNotFound {
		return GrantAuthorization{}, false, nil
	}
	if err != nil {
		return GrantAuthorization{}, false, err
	}
	m := body.Authorization
	if m.Vault != v || m.GrantID != grantID.String() {
		return GrantAuthorization{}, false, errors.New("indexer authorization is for another vault or grant")
	}
	if a.Nonce, err = strconv.ParseUint(m.Nonce, 10, 64); err != nil {
		return GrantAuthorization{}, false, errors.New("indexer authorization nonce is not a uint64")
	}
	if a.ExpiresAt, err = strconv.ParseUint(m.ExpiresAt, 10, 64); err != nil {
		return GrantAuthorization{}, false, errors.New("indexer authorization expiresAt is not a uint64")
	}
	a.Reporter = m.Reporter
	return a, true, nil
}

// maxOperatorVaultPages bounds how many pages of 200 vaults OperatorVaults reads.
const maxOperatorVaultPages = 100

// OperatorVaults pages through GET {BaseURL}/v1/operators/{operator}/vaults?active=true and returns the vaults that
// gave operator at least one grant the indexer sees as live, in creation order. The list is advisory: a runner
// re-verifies each vault's settings and grants on-chain before it trades.
func (c IndexerClient) OperatorVaults(ctx context.Context, operator common.Address) ([]common.Address, error) {
	var out []common.Address
	seen := map[common.Address]bool{}
	cursor := 0
	for range maxOperatorVaultPages {
		var page struct {
			Items []struct {
				Address common.Address `json:"address"`
			} `json:"items"`
			NextCursor *int `json:"nextCursor"`
		}
		q := url.Values{"active": {"true"}, "cursor": {strconv.Itoa(cursor)}, "limit": {"200"}}
		if err := c.get(ctx, &page, q, "v1", "operators", strings.ToLower(operator.Hex()), "vaults"); err != nil {
			return nil, err
		}
		for _, v := range page.Items {
			if v.Address == (common.Address{}) || seen[v.Address] {
				continue
			}
			seen[v.Address] = true
			out = append(out, v.Address)
		}
		if page.NextCursor == nil {
			return out, nil
		}
		if *page.NextCursor <= cursor {
			return nil, errors.New("indexer vault paging does not advance")
		}
		cursor = *page.NextCursor
	}
	return nil, errors.New("too many vaults for the operator")
}

func stringsReader(s string) io.Reader { return strings.NewReader(s) }
