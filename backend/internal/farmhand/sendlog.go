package farmhand

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// SendEntry is one transaction the runner is about to broadcast, written to the send log and synced to disk before
// the broadcast. A crash between the broadcast and the tick's audit record leaves the entry without an audit record;
// on restart the entry joins the book as a pending trade, and its receipt settles it before any sale (MergeSends).
type SendEntry struct {
	Time         time.Time  `json:"time"`
	Strategy     string     `json:"strategy"`
	ChainID      uint64     `json:"chainId"`
	Vault        string     `json:"vault"`
	SettingsHash string     `json:"settingsHash"`
	GrantID      string     `json:"grantId"`
	Side         sdk.Action `json:"side"`
	Asset        string     `json:"asset"`
	AmountIn     string     `json:"amountIn"`
	TxHash       string     `json:"txHash"`
	Nonce        uint64     `json:"nonce"`
}

// SendLog is an append-only, fsynced JSONL file of SendEntry.
type SendLog struct {
	Path string
	mu   sync.Mutex
}

// SendMeta is what a unit knows about its sends: its strategy, vault, settings, grants, and asset.
type SendMeta struct {
	Strategy     string
	ChainID      uint64
	Vault        string
	SettingsHash string
	Asset        string
	Buy, Sell    *big.Int
	Now          func() time.Time
}

// Hook returns the executor's BeforeSend for a unit: it reads the grant and amount from the signed execute call and
// appends the entry, synced, before the broadcast. A transaction it cannot record is never sent.
func (l *SendLog) Hook(m SendMeta) func(tx *types.Transaction, nonce uint64) error {
	return func(tx *types.Transaction, nonce uint64) error {
		data := tx.Data()
		if len(data) < 4 {
			return errors.New("not an execute call")
		}
		args, err := vault.ABI.Methods["execute"].Inputs.Unpack(data[4:])
		if err != nil || len(args) < 2 {
			return errors.New("not an execute call")
		}
		grant, _ := args[0].(*big.Int)
		amount, _ := args[1].(*big.Int)
		if grant == nil || amount == nil {
			return errors.New("not an execute call")
		}
		side := sdk.ActionBuy
		switch {
		case m.Buy != nil && grant.Cmp(m.Buy) == 0:
		case m.Sell != nil && grant.Cmp(m.Sell) == 0:
			side = sdk.ActionSell
		default:
			return errors.New("execute on a grant that is not the unit's")
		}
		return l.Append(SendEntry{Time: m.Now().UTC(), Strategy: m.Strategy, ChainID: m.ChainID, Vault: strings.ToLower(m.Vault),
			SettingsHash: m.SettingsHash, GrantID: grant.String(), Side: side, Asset: m.Asset, AmountIn: amount.String(),
			TxHash: tx.Hash().Hex(), Nonce: nonce})
	}
}

// Append writes one entry and syncs the file.
func (l *SendLog) Append(e SendEntry) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	line, err := json.Marshal(e)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(l.Path), 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(l.Path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(line, '\n')); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// LoadSends reads a send log. A missing file is empty; a truncated final line, as a crash can leave, is skipped.
func LoadSends(path string) ([]SendEntry, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []SendEntry
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 4096), 1<<20)
	var pending error
	for sc.Scan() {
		if pending != nil {
			return nil, pending
		}
		var e SendEntry
		if err := json.Unmarshal(sc.Bytes(), &e); err != nil {
			pending = fmt.Errorf("send log line: %w", err)
			continue
		}
		out = append(out, e)
	}
	return out, sc.Err()
}

// MergeSends adds to a restored book every send of the unit (its strategy, chain, vault, and grants) that the book
// does not hold, as a pending trade with the order's amount, so its receipt settles it before any sale. It also
// moves resetAt back to the earliest send under the current settings when that is earlier, because a crash before a
// tick's audit record can leave the audit log without the first tick under new settings.
func MergeSends(trades []sdk.Trade, resetAt time.Time, sends []SendEntry, f BookFilter, settingsHash string) ([]sdk.Trade, time.Time) {
	have := map[string]bool{}
	for _, t := range trades {
		if t.TxHash != "" {
			have[strings.ToLower(t.TxHash)] = true
		}
	}
	out := append([]sdk.Trade(nil), trades...)
	for _, e := range sends {
		grant, ok := new(big.Int).SetString(e.GrantID, 10)
		amount, ok2 := new(big.Int).SetString(e.AmountIn, 10)
		if !ok || !ok2 || !f.match(e.Strategy, e.ChainID, e.Vault, grant) {
			continue
		}
		if e.SettingsHash == settingsHash && (resetAt.IsZero() || e.Time.Before(resetAt)) {
			resetAt = e.Time
		}
		if have[strings.ToLower(e.TxHash)] {
			continue
		}
		n := e.Nonce
		out = append(out, sdk.Trade{Time: e.Time, Side: e.Side, Asset: e.Asset, Amount: amount, Pending: true, TxHash: e.TxHash, Nonce: &n})
		have[strings.ToLower(e.TxHash)] = true
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Time.Before(out[j].Time) })
	return out, resetAt
}
