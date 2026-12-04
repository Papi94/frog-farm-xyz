package fleet

import (
	"context"
	"crypto/ecdsa"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// Reporting sends every unit's ticks to the indexer as signed reports, as REPORTER_KEY_FILE does for one farmhand.
// No owner signature is involved: a ReporterAuthorization is signed by the grant's operator, which is the fleet's own
// key, so the fleet authorizes its reporter for each unit's grants itself.
type Reporting struct {
	// Key is the reporter key. It must differ from the operator key.
	Key *ecdsa.PrivateKey
	// OperatorKey signs the authorizations. It must be Config.Operator's key.
	OperatorKey *ecdsa.PrivateKey
	Ingest      *reporter.Client
	// Current reads the authorization the indexer stores for a grant, so a new one takes a higher nonce.
	Current func(ctx context.Context, v common.Address, grantID *big.Int) (settings.GrantAuthorization, bool, error)
	// Lifetime is how long a new authorization is valid; it is renewed when less than a third is left. Zero means
	// 30 days.
	Lifetime time.Duration
}

func (r *Reporting) validate(operator common.Address) error {
	switch {
	case r.Key == nil || r.OperatorKey == nil || r.Ingest == nil || r.Current == nil:
		return errors.New("reporting needs a reporter key, the operator key, an ingest client, and the indexer")
	case crypto.PubkeyToAddress(r.OperatorKey.PublicKey) != operator:
		return errors.New("reporting: the authorization key is not the operator's")
	case crypto.PubkeyToAddress(r.Key.PublicKey) == operator:
		return errors.New("reporting: the reporter key is the operator key; use a separate reporter key")
	}
	if r.Lifetime <= 0 {
		r.Lifetime = 30 * 24 * time.Hour
	}
	return nil
}

// coalesceFile keeps a unit's hold.v2 coalesce counters across restarts.
const coalesceFile = "report-coalesce.json"

// authFile is a unit's authorization file, written before any authorization in it is submitted, so a nonce the fleet
// signed is never signed again for other content.
const authFile = "reporter-authorizations.json"

// startReporter authorizes the reporter for the unit's grants and starts its reporter. Any failure leaves the unit
// trading without reports; reporting never changes a tick.
func (f *Fleet) startReporter(ctx context.Context, k unitKey, spec sdk.Spec, stable common.Address, buy, sell *big.Int, log *audit.Log) (*reporter.Reporter, error) {
	rp := f.cfg.Reporting
	var grants []*big.Int
	for _, g := range []*big.Int{buy, sell} {
		if g != nil {
			grants = append(grants, g)
		}
	}
	dir := UnitDir(f.cfg.StateDir, f.cfg.Chain.ChainID, k.vault, k.farmhand, k.asset)
	auths, err := f.authorize(ctx, k.vault, grants, filepath.Join(dir, authFile))
	if err != nil {
		return nil, err
	}
	seqs, err := f.sequencesFor(k.vault)
	if err != nil {
		return nil, err
	}
	return reporter.New(reporter.Options{
		ChainID: f.cfg.Chain.ChainID, Vault: k.vault, Operator: f.cfg.Operator, Key: rp.Key, Authorizations: auths,
		Pairing:   reporter.Pairing{BuyGrant: buy, SellGrant: sell, StockToken: k.asset, QuoteToken: stable},
		Sequences: seqs, Ingest: rp.Ingest, Redactor: f.cfg.Redactor, Audit: log, Logger: f.cfg.Logger, Now: f.cfg.Now,
		Farmhand: spec.Name, Strategy: audit.Strategy{Name: spec.Name, Version: spec.Version},
		// v2 holds go to the primary grant only (PLAN D8), with nextCheckAt one interval on and the run of repeated
		// holds counted in the unit's state directory.
		Interval: f.cfg.Interval, CoalescePath: filepath.Join(dir, coalesceFile),
	})
}

// authorize returns a current authorization of the reporter for each grant: the newest one the unit's file or the
// indexer holds when it names this reporter and has a third of its lifetime left, or a new one with a higher nonce.
// It writes the file before returning.
func (f *Fleet) authorize(ctx context.Context, v common.Address, grants []*big.Int, path string) ([]reporter.SignedAuthorization, error) {
	rp := f.cfg.Reporting
	repAddr := crypto.PubkeyToAddress(rp.Key.PublicKey)
	now := uint64(max(f.cfg.Now().Unix(), 0))
	renewBy := now + uint64(rp.Lifetime/3/time.Second)
	local := map[string]reporter.SignedAuthorization{}
	switch existing, err := reporter.ReadAuthorizations(path); {
	case err == nil:
		for _, a := range existing {
			local[a.Authorization.GrantID.String()] = a
		}
	case !errors.Is(err, os.ErrNotExist):
		return nil, fmt.Errorf("authorization file: %w", err)
	}
	out := make([]reporter.SignedAuthorization, 0, len(grants))
	changed := false
	for _, g := range grants {
		cur, found, err := rp.Current(ctx, v, g)
		if err != nil {
			return nil, fmt.Errorf("read the grant's authorization: %w", err)
		}
		l, haveLocal := local[g.String()]
		usable := func(a report.Authorization) bool { return a.Reporter == repAddr && a.ExpiresAt > renewBy }
		if haveLocal && (!found || l.Authorization.Nonce >= cur.Nonce) && usable(l.Authorization) {
			out = append(out, l)
			continue
		}
		var a report.Authorization
		if found && (!haveLocal || cur.Nonce >= l.Authorization.Nonce) && usable(report.Authorization{Reporter: cur.Reporter, ExpiresAt: cur.ExpiresAt}) {
			// The indexer holds a usable one the file lost: sign the same message again. Signatures are deterministic
			// (RFC 6979), so the bytes match and the indexer answers duplicate.
			a = report.Authorization{Vault: v, GrantID: g, Operator: f.cfg.Operator, Reporter: repAddr, Nonce: cur.Nonce, ExpiresAt: cur.ExpiresAt}
		} else {
			var nonce uint64
			if found {
				nonce = cur.Nonce
			}
			if haveLocal {
				nonce = max(nonce, l.Authorization.Nonce)
			}
			a = report.Authorization{Vault: v, GrantID: new(big.Int).Set(g), Operator: f.cfg.Operator, Reporter: repAddr,
				Nonce: nonce + 1, ExpiresAt: now + uint64(rp.Lifetime/time.Second)}
		}
		req, err := report.SignAuthorization(f.cfg.Chain.ChainID, a, rp.OperatorKey)
		if err != nil {
			return nil, err
		}
		out = append(out, reporter.SignedAuthorization{ChainID: f.cfg.Chain.ChainID, Authorization: a, Request: req})
		changed = true
	}
	if changed {
		b, err := reporter.EncodeAuthorizations(out)
		if err != nil {
			return nil, err
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, err
		}
		if err := reporter.WriteFileAtomic(path, b, 0o600); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// sequencesFor returns the vault's report sequence store, shared by its units: sequences are per grant, and one
// store per file keeps them from ever being reused.
func (f *Fleet) sequencesFor(v common.Address) (*reporter.Sequences, error) {
	if s, ok := f.seqs[v]; ok {
		return s, nil
	}
	s, err := reporter.OpenSequences(filepath.Join(vaultDir(f.cfg.StateDir, f.cfg.Chain.ChainID, v), "report-sequences.json"))
	if err != nil {
		return nil, err
	}
	f.seqs[v] = s
	return s, nil
}
