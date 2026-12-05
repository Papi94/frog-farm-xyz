package drip

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/units"
)

// Chain is the RPC surface the drip uses. *ethclient.Client satisfies it.
type Chain interface {
	CodeAt(ctx context.Context, account common.Address, blockNumber *big.Int) ([]byte, error)
	BalanceAt(ctx context.Context, account common.Address, blockNumber *big.Int) (*big.Int, error)
	NonceAt(ctx context.Context, account common.Address, blockNumber *big.Int) (uint64, error)
	PendingNonceAt(ctx context.Context, account common.Address) (uint64, error)
	SuggestGasPrice(ctx context.Context) (*big.Int, error)
	EstimateGas(ctx context.Context, msg ethereum.CallMsg) (uint64, error)
	CallContract(ctx context.Context, msg ethereum.CallMsg, blockNumber *big.Int) ([]byte, error)
	SendTransaction(ctx context.Context, tx *types.Transaction) error
	TransactionReceipt(ctx context.Context, txHash common.Hash) (*types.Receipt, error)
}

// Refusal is a request the drip declines, with the HTTP status and stable error code the API returns.
type Refusal struct {
	HTTPStatus     int
	Code           string
	Message        string
	RetryAfter     time.Duration
	NextEligibleAt time.Time
	Drip           *Record
}

func (r *Refusal) Error() string { return r.Code + ": " + r.Message }

func refuse(status int, code, msg string) *Refusal {
	return &Refusal{HTTPStatus: status, Code: code, Message: msg}
}

// Request is one POST /v1/drip.
type Request struct {
	Address        string
	TurnstileToken string
	IdempotencyKey string
	// ClientIP is the caller's IP as resolved by the HTTP layer.
	ClientIP string
}

// Service runs the drip. Create it with New, start Run in a goroutine, and serve its Handler.
type Service struct {
	cfg      Settings
	chain    Chain
	signer   exec.Signer
	verifier Verifier
	store    *Store
	log      *slog.Logger
	now      func() time.Time

	// mu guards the store and every Record and Leg in it. Every write to a Record happens with mu held. Goroutines
	// other than the worker read Records only with mu held and hand out clones (await, Status, refusals), never the
	// live pointers. The worker (Run: process, signSend, awaitLeg, legError, reconcile) is the only writer; outside mu
	// it reads only fields that never change after creation (ID, Address, Asset, Amount, Decimals, Token) or values it
	// copied under mu.
	mu        sync.Mutex
	done      map[string]chan struct{}
	queue     chan string
	nextNonce uint64

	cacheMu sync.Mutex
	cache   *poolState
	// poolRefresh lets one status request at a time refresh the cached hot wallet balances; the others wait for it.
	poolRefresh sync.Mutex
	// codeMu guards codeCache: whether an address held code when the status endpoint last asked, so repeated status
	// reads do not each cost a CodeAt. POST /v1/drip always reads the chain.
	codeMu    sync.Mutex
	codeCache map[common.Address]codeEntry

	red *redact.Redactor

	// afterRecord, when set (tests only), runs after a signed transfer is recorded and before the kill switch is
	// checked for its broadcast: the window a pause can land in.
	afterRecord func()
}

// SetRedactor scrubs known secret values (such as a keyed RPC URL) from every error the service logs or stores. Call it
// before Run.
func (s *Service) SetRedactor(r *redact.Redactor) { s.red = r }

// clean bounds and redacts error text from RPC nodes before it is logged or stored.
func (s *Service) clean(msg string) string {
	if s.red != nil {
		msg = s.red.String(msg)
	}
	return bounded(msg)
}

type codeEntry struct {
	contract bool
	at       time.Time
}

type poolState struct {
	at     time.Time
	native *big.Int
	tokens map[common.Address]*big.Int
}

var (
	erc20ABI = mustABI(`[
		{"type":"function","name":"transfer","stateMutability":"nonpayable","inputs":[{"name":"to","type":"address"},{"name":"amount","type":"uint256"}],"outputs":[{"type":"bool"}]},
		{"type":"function","name":"balanceOf","stateMutability":"view","inputs":[{"name":"a","type":"address"}],"outputs":[{"type":"uint256"}]}]`)
	faucetABI = mustABI(`[
		{"type":"function","name":"tokenA","stateMutability":"view","inputs":[],"outputs":[{"type":"address"}]},
		{"type":"function","name":"tokenB","stateMutability":"view","inputs":[],"outputs":[{"type":"address"}]},
		{"type":"function","name":"amountA","stateMutability":"view","inputs":[],"outputs":[{"type":"uint256"}]},
		{"type":"function","name":"amountB","stateMutability":"view","inputs":[],"outputs":[{"type":"uint256"}]}]`)
)

func mustABI(s string) abi.ABI {
	a, err := abi.JSON(strings.NewReader(s))
	if err != nil {
		panic(err)
	}
	return a
}

// New opens the store and fills token amounts left to the faucet. now may be nil.
func New(ctx context.Context, cfg Settings, chain Chain, signer exec.Signer, verifier Verifier, log *slog.Logger, now func() time.Time) (*Service, error) {
	if now == nil {
		now = time.Now
	}
	if signer == nil || verifier == nil || chain == nil {
		return nil, errors.New("drip needs a chain, a signer and a verifier")
	}
	cfg.Refuse[signer.Address()] = true
	st, err := OpenStore(cfg.StateDir, now())
	if err != nil {
		return nil, fmt.Errorf("drip store: %w", err)
	}
	s := &Service{
		cfg: cfg, chain: chain, signer: signer, verifier: verifier, store: st, log: log, now: now,
		done: map[string]chan struct{}{}, queue: make(chan string, cfg.MaxQueue+64),
		codeCache: map[common.Address]codeEntry{},
	}
	if err := s.fillFaucetAmounts(ctx); err != nil {
		st.Close()
		return nil, err
	}
	for _, rec := range st.All() {
		if migrateLegs(rec, log) {
			if err := st.Put(rec); err != nil {
				st.Close()
				return nil, fmt.Errorf("drip store migration: %w", err)
			}
		}
		for _, l := range rec.Legs {
			if (l.Status == LegConfirmed || l.Status == LegReverted || l.Status == LegUnknown) && l.Nonce != nil && *l.Nonce+1 > s.nextNonce {
				s.nextNonce = *l.Nonce + 1
			}
		}
		if rec.Status == StatusPending {
			s.done[rec.ID] = make(chan struct{})
		}
	}
	return s, nil
}

// migrateLegs upgrades records written before nonces were pinned. A recorded signature pins its own nonce. A transfer
// that was dropped and is waiting to be signed again has lost its earlier nonce, so it cannot be re-signed safely: it
// becomes unknown (possibly paid) and the reconciler watches its hashes.
func migrateLegs(rec *Record, log *slog.Logger) bool {
	changed := false
	for _, l := range rec.Legs {
		switch {
		case l.PinnedNonce != nil:
		case l.Status == LegSent && l.Nonce != nil:
			n := *l.Nonce
			l.PinnedNonce = &n
			changed = true
		case l.Status == LegPlanned && len(l.Dropped) > 0:
			l.Status, l.Error = LegUnknown, "dropped before nonces were pinned; possibly paid, never signed again"
			changed = true
			log.Warn("drip migration: unpinned dropped transfer marked unknown", "id", rec.ID, "asset", l.Asset)
		}
		// Older builds ended a broadcast transfer as failed after its attempts. It may have executed.
		if l.Status == LegFailed && l.everBroadcast() {
			l.Status, l.Error = LegUnknown, "failed after broadcast under an older build; possibly paid, never signed again"
			changed = true
			log.Warn("drip migration: broadcast transfer marked unknown", "id", rec.ID, "asset", l.Asset)
		}
	}
	done := true
	for _, l := range rec.Legs {
		done = done && l.terminal()
	}
	// A finished drip is classified again with today's rules: older builds labelled an all-reverted drip, or one with
	// a broadcast transfer, as failed.
	if done && rec.Status != StatusPending {
		if st := finalStatus(rec.Legs); st != rec.Status {
			log.Warn("drip migration: status relabelled", "id", rec.ID, "from", rec.Status, "to", st)
			rec.Status = st
			changed = true
		}
	} else if done && changed {
		rec.Status = finalStatus(rec.Legs)
	}
	return changed
}

// Close closes the store. Call it after Run returns.
func (s *Service) Close() error { return s.store.Close() }

// Settings returns the effective settings, with faucet amounts filled.
func (s *Service) Settings() Settings { return s.cfg }

func (s *Service) fillFaucetAmounts(ctx context.Context) error {
	need := false
	for _, t := range s.cfg.Tokens {
		need = need || t.Amount == nil
	}
	if !need {
		return nil
	}
	read := func(name string) ([]any, error) {
		data, _ := faucetABI.Pack(name)
		out, err := s.chain.CallContract(ctx, ethereum.CallMsg{To: &s.cfg.Faucet, Data: data}, nil)
		if err != nil {
			return nil, fmt.Errorf("faucet %s: %w", name, err)
		}
		return faucetABI.Unpack(name, out)
	}
	amounts := map[common.Address]*big.Int{}
	for _, side := range []string{"A", "B"} {
		tok, err := read("token" + side)
		if err != nil {
			return err
		}
		amt, err := read("amount" + side)
		if err != nil {
			return err
		}
		amounts[tok[0].(common.Address)] = amt[0].(*big.Int)
	}
	for i, t := range s.cfg.Tokens {
		if t.Amount != nil {
			continue
		}
		a, ok := amounts[t.Address]
		if !ok || a.Sign() <= 0 {
			return fmt.Errorf("token %s: the faucet pays no amount of it; set an amount", t.Symbol)
		}
		s.cfg.Tokens[i].Amount = new(big.Int).Set(a)
	}
	return nil
}

// ---------------------------------------------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------------------------------------------

var idemPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{8,128}$`)

// ParseAddress accepts a 0x-prefixed 20-byte hex address, in any case. Mixed case must be a valid checksum.
func ParseAddress(s string) (common.Address, error) {
	if len(s) != 42 || !strings.HasPrefix(s, "0x") || !common.IsHexAddress(s) {
		return common.Address{}, errors.New("address must be 0x followed by 40 hex digits")
	}
	a := common.HexToAddress(s)
	body := s[2:]
	if body != strings.ToLower(body) && body != strings.ToUpper(body) && a.Hex() != s {
		return common.Address{}, errors.New("address checksum does not match")
	}
	return a, nil
}

// systemAddress reports the zero address and Hedera's reserved long-zero range (accounts 0.0.1 to 0.0.1000:
// system accounts and precompiles).
func systemAddress(a common.Address) bool {
	for _, b := range a[:18] {
		if b != 0 {
			return false
		}
	}
	return uint16(a[18])<<8|uint16(a[19]) <= 1000
}

// Drip runs one request. It returns the drip (finished, or still pending after RespondWithin) or a *Refusal.
// replay is true when an idempotency key matched an earlier drip.
func (s *Service) Drip(ctx context.Context, req Request) (rec *Record, replay bool, err error) {
	addr, err := ParseAddress(req.Address)
	if err != nil {
		return nil, false, refuse(400, "invalid-address", err.Error())
	}
	idem := ""
	if req.IdempotencyKey != "" {
		if !idemPattern.MatchString(req.IdempotencyKey) {
			return nil, false, refuse(400, "bad-request", "idempotencyKey must be 8 to 128 characters of A-Z, a-z, 0-9, _ or -")
		}
		idem = hashHex([]byte("idem\x00" + req.IdempotencyKey))
	}
	ipKey := s.ipHash(req.ClientIP)

	s.mu.Lock()
	if prev, r := s.replayLocked(idem, addr); r != nil || prev != nil {
		s.mu.Unlock()
		if r != nil {
			return nil, false, r
		}
		return s.await(ctx, prev.ID), true, nil
	}
	r := s.precheckLocked(addr, ipKey, s.cfg.NativeAmount)
	s.mu.Unlock()
	if r != nil {
		return nil, false, r
	}

	if err := s.verifier.Verify(ctx, req.TurnstileToken, req.ClientIP); err != nil {
		if errors.Is(err, ErrTurnstileRefused) {
			reason := strings.TrimPrefix(strings.TrimPrefix(err.Error(), ErrTurnstileRefused.Error()), ": ")
			s.log.Info("drip refused", "reason", "turnstile-failed", "detail", reason, "address", addr.Hex(), "ip", ipKey[:12])
			return nil, false, refuse(403, "turnstile-failed", "the human check did not pass ("+reason+"); solve it again")
		}
		s.log.Warn("turnstile unavailable", "err", s.clean(err.Error()))
		return nil, false, &Refusal{HTTPStatus: 503, Code: "turnstile-unavailable", Message: "the human check service is unavailable; try again shortly", RetryAfter: 30 * time.Second}
	}

	p, r := s.plan(ctx, addr)
	if r != nil {
		s.log.Info("drip refused", "reason", r.Code, "address", addr.Hex(), "ip", ipKey[:12])
		return nil, false, r
	}

	s.mu.Lock()
	if prev, r := s.replayLocked(idem, addr); r != nil || prev != nil {
		s.mu.Unlock()
		if r != nil {
			return nil, false, r
		}
		return s.await(ctx, prev.ID), true, nil
	}
	if r := s.precheckLocked(addr, ipKey, p.reserved); r != nil {
		s.mu.Unlock()
		s.log.Info("drip refused", "reason", r.Code, "address", addr.Hex(), "ip", ipKey[:12])
		return nil, false, r
	}
	if r := s.poolCheckLocked(p); r != nil {
		s.mu.Unlock()
		s.log.Warn("drip refused", "reason", r.Code, "address", addr.Hex())
		return nil, false, r
	}
	now := s.now()
	rec = &Record{
		ID: newID(), Address: addr, IPHash: ipKey, IdemHash: idem, CreatedAt: now, UpdatedAt: now,
		Status: StatusPending, NewAccount: p.newAccount, Reserved: p.reserved, Legs: p.legs,
	}
	if err := s.store.Put(rec); err != nil {
		s.mu.Unlock()
		s.log.Error("drip store write failed", "err", err)
		return nil, false, refuse(503, "unavailable", "the drip cannot record requests right now")
	}
	s.done[rec.ID] = make(chan struct{})
	s.queue <- rec.ID // capacity exceeds MaxQueue, checked in precheckLocked
	s.mu.Unlock()
	s.log.Info("drip accepted", "id", rec.ID, "address", addr.Hex(), "newAccount", p.newAccount,
		"reservedWei", p.reserved.String(), "ip", ipKey[:12])
	return s.await(ctx, rec.ID), false, nil
}

// replayLocked returns the earlier drip with the same idempotency key that is not failed, or a refusal when it was for
// another address.
func (s *Service) replayLocked(idem string, addr common.Address) (*Record, *Refusal) {
	if idem == "" {
		return nil, nil
	}
	var found *Record
	for _, rec := range s.store.All() {
		if rec.IdemHash != idem {
			continue
		}
		// A key belongs to one address forever, whatever became of its drips.
		if rec.Address != addr {
			return nil, refuse(409, "idempotency-mismatch", "this idempotencyKey was used for another address")
		}
		// A failed drip never broadcast anything and is not replayed: a retry with its key is a new attempt (with a new
		// Turnstile token). Every other drip is replayed, so a key has at most one drip that could have paid.
		if rec.counts() {
			found = rec
		}
	}
	return found, nil
}

// availabilityLocked is the kill switch: config, the pause file.
func (s *Service) availabilityLocked() *Refusal {
	if !s.cfg.Enabled {
		return refuse(503, "disabled", "the test funds drip is turned off")
	}
	if s.cfg.PauseFile != "" {
		// Fail closed: a pause file the service cannot check (permissions, I/O) pauses the drip too.
		if _, err := os.Stat(s.cfg.PauseFile); !errors.Is(err, os.ErrNotExist) {
			return refuse(503, "paused", "the test funds drip is paused")
		}
	}
	return nil
}

func (s *Service) precheckLocked(addr common.Address, ipKey string, reserve *big.Int) *Refusal {
	if r := s.availabilityLocked(); r != nil {
		return r
	}
	if s.cfg.Refuse[addr] || systemAddress(addr) {
		return refuse(403, "refused-address", "this address cannot receive test funds")
	}
	now := s.now()
	if r := s.cooldownLocked(addr, ipKey, now); r != nil {
		return r
	}
	if r := s.capLocked(reserve, now); r != nil {
		return r
	}
	pending := 0
	for _, rec := range s.store.All() {
		if rec.Status == StatusPending {
			pending++
		}
	}
	if pending >= s.cfg.MaxQueue {
		return &Refusal{HTTPStatus: 503, Code: "busy", Message: "the drip is busy; try again in a minute", RetryAfter: time.Minute}
	}
	return nil
}

// cooldownLocked applies the two claim limits. The primary one is per wallet: one counted drip per address per
// AddressCooldown (address-cooldown). The looser one is per network connection, against abuse: at most IPMaxClaims
// counted drips per client IP per IPCooldown (ip-cooldown), so testers sharing an office or VPN are not refused one
// after another. Both are read from the persisted drip log, so they survive restarts.
func (s *Service) cooldownLocked(addr common.Address, ipKey string, now time.Time) *Refusal {
	var byAddr *Record
	var byIP []time.Time
	for _, rec := range s.store.All() {
		if !rec.counts() {
			continue
		}
		if rec.Address == addr && now.Sub(rec.CreatedAt) < s.cfg.AddressCooldown {
			byAddr = rec
		}
		if ipKey != "" && rec.IPHash == ipKey && now.Sub(rec.CreatedAt) < s.cfg.IPCooldown {
			byIP = append(byIP, rec.CreatedAt)
		}
	}
	if byAddr != nil {
		next := byAddr.CreatedAt.Add(s.cfg.AddressCooldown)
		return &Refusal{HTTPStatus: 429, Code: "address-cooldown", Message: "this wallet already received test funds today; one drip per wallet per day",
			RetryAfter: next.Sub(now), NextEligibleAt: next, Drip: byAddr.clone()}
	}
	if limit := s.cfg.IPMaxClaims; limit > 0 && len(byIP) >= limit {
		// The network may claim again once enough of its drips leave the window to bring it under the limit.
		slices.SortFunc(byIP, func(a, b time.Time) int { return a.Compare(b) })
		next := byIP[len(byIP)-limit].Add(s.cfg.IPCooldown)
		return &Refusal{HTTPStatus: 429, Code: "ip-cooldown",
			Message:    fmt.Sprintf("too many claims from this network today; at most %d per network per day", limit),
			RetryAfter: next.Sub(now), NextEligibleAt: next}
	}
	return nil
}

// capLocked checks the rolling hourly and daily caps with reserve added.
func (s *Service) capLocked(reserve *big.Int, now time.Time) *Refusal {
	for _, w := range []struct {
		name   string
		window time.Duration
		cap    *big.Int
	}{{"hourly", time.Hour, s.cfg.HourlyCap}, {"daily", 24 * time.Hour, s.cfg.DailyCap}} {
		used := new(big.Int)
		var inWindow []*Record
		for _, rec := range s.store.All() {
			if rec.counts() && now.Sub(rec.CreatedAt) < w.window && rec.Reserved != nil {
				used.Add(used, rec.Reserved)
				inWindow = append(inWindow, rec)
			}
		}
		if new(big.Int).Add(used, reserve).Cmp(w.cap) <= 0 {
			continue
		}
		// Retry once enough of the oldest drips leave the window.
		retry := w.window
		left := new(big.Int).Set(used)
		for _, rec := range inWindow {
			left.Sub(left, rec.Reserved)
			if new(big.Int).Add(left, reserve).Cmp(w.cap) <= 0 {
				retry = rec.CreatedAt.Add(w.window).Sub(now)
				break
			}
		}
		return &Refusal{HTTPStatus: 429, Code: "cap-reached", Message: "the " + w.name + " test funds budget is used up; try again later",
			RetryAfter: retry, NextEligibleAt: now.Add(retry)}
	}
	return nil
}

// plan reads the chain: refuses contracts, prices every transfer, and reads the hot wallet's balances.
type plan struct {
	legs       []*Leg
	reserved   *big.Int
	newAccount bool
	native     *big.Int
	tokens     map[common.Address]*big.Int
}

func (s *Service) plan(ctx context.Context, addr common.Address) (*plan, *Refusal) {
	unavailable := func(what string, err error) *Refusal {
		s.log.Warn("drip chain read failed", "what", what, "err", s.clean(err.Error()))
		return &Refusal{HTTPStatus: 503, Code: "chain-unavailable", Message: "the testnet RPC is not answering; try again shortly", RetryAfter: 30 * time.Second}
	}
	code, err := s.chain.CodeAt(ctx, addr, nil)
	if err != nil {
		return nil, unavailable("code", err)
	}
	if len(code) > 0 {
		return nil, refuse(403, "contract-address", "this address is a contract; use a wallet address")
	}
	bal, err := s.chain.BalanceAt(ctx, addr, nil)
	if err != nil {
		return nil, unavailable("balance", err)
	}
	nonce, err := s.chain.NonceAt(ctx, addr, nil)
	if err != nil {
		return nil, unavailable("nonce", err)
	}
	price, err := s.chain.SuggestGasPrice(ctx)
	if err != nil {
		return nil, unavailable("gas price", err)
	}
	if price.Cmp(s.cfg.MaxFeePerGas) > 0 {
		return nil, &Refusal{HTTPStatus: 503, Code: "gas-price-high", Message: "testnet gas is above the drip's cap; try again later", RetryAfter: 5 * time.Minute}
	}
	p := &plan{reserved: new(big.Int).Set(s.cfg.NativeAmount), newAccount: bal.Sign() == 0 && nonce == 0, tokens: map[common.Address]*big.Int{}}
	legs := []*Leg{{Asset: s.cfg.NativeSymbol, Amount: new(big.Int).Set(s.cfg.NativeAmount), Decimals: nativeDecimals, Status: LegPlanned}}
	for _, t := range s.cfg.Tokens {
		tok := t.Address
		legs = append(legs, &Leg{Asset: t.Symbol, Token: &tok, Amount: new(big.Int).Set(t.Amount), Decimals: t.Decimals, Status: LegPlanned})
	}
	for _, l := range legs {
		gas, err := s.chain.EstimateGas(ctx, s.callMsg(addr, l))
		if err != nil {
			return nil, unavailable("estimate "+l.Asset, err)
		}
		limit := s.gasLimit(gas)
		if limit > s.cfg.MaxGasPerTx {
			return nil, refuse(503, "gas-too-high", fmt.Sprintf("sending %s would need %d gas, above the drip's cap", l.Asset, limit))
		}
		l.Gas = gas
		p.reserved.Add(p.reserved, new(big.Int).Mul(price, new(big.Int).SetUint64(limit)))
	}
	p.legs = legs
	hot := s.signer.Address()
	if p.native, err = s.chain.BalanceAt(ctx, hot, nil); err != nil {
		return nil, unavailable("hot balance", err)
	}
	for _, t := range s.cfg.Tokens {
		b, err := s.tokenBalance(ctx, t.Address, hot)
		if err != nil {
			return nil, unavailable("pool "+t.Symbol, err)
		}
		p.tokens[t.Address] = b
	}
	s.storePool(p.native, p.tokens)
	return p, nil
}

func (s *Service) tokenBalance(ctx context.Context, token, holder common.Address) (*big.Int, error) {
	data, _ := erc20ABI.Pack("balanceOf", holder)
	out, err := s.chain.CallContract(ctx, ethereum.CallMsg{To: &token, Data: data}, nil)
	if err != nil {
		return nil, err
	}
	v, err := erc20ABI.Unpack("balanceOf", out)
	if err != nil {
		return nil, err
	}
	return v[0].(*big.Int), nil
}

// poolCheckLocked refuses when the hot wallet cannot cover this drip on top of those still pending: the native floor,
// and each token's pool.
func (s *Service) poolCheckLocked(p *plan) *Refusal {
	outNative := new(big.Int).Set(p.reserved)
	outTokens := map[common.Address]*big.Int{}
	for _, l := range p.legs {
		if l.Token != nil {
			outTokens[*l.Token] = new(big.Int).Set(l.Amount)
		}
	}
	for _, rec := range s.store.All() {
		if rec.Status != StatusPending {
			continue
		}
		outNative.Add(outNative, rec.Reserved)
		for _, l := range rec.Legs {
			if l.Token != nil && !l.terminal() {
				if outTokens[*l.Token] == nil {
					outTokens[*l.Token] = new(big.Int)
				}
				outTokens[*l.Token].Add(outTokens[*l.Token], l.Amount)
			}
		}
	}
	if new(big.Int).Sub(p.native, outNative).Cmp(s.cfg.MinBalance) < 0 {
		return &Refusal{HTTPStatus: 503, Code: "low-balance", Message: "the drip wallet is low and is being topped up; try again later", RetryAfter: time.Hour}
	}
	for tok, need := range outTokens {
		if have := p.tokens[tok]; have == nil || have.Cmp(need) < 0 {
			return &Refusal{HTTPStatus: 503, Code: "pool-empty", Message: "the test token pool is empty and is being refilled; try again later", RetryAfter: time.Hour}
		}
	}
	return nil
}

func (s *Service) callMsg(to common.Address, l *Leg) ethereum.CallMsg {
	if l.Token == nil {
		return ethereum.CallMsg{From: s.signer.Address(), To: &to, Value: new(big.Int).Set(l.Amount)}
	}
	data, _ := erc20ABI.Pack("transfer", to, l.Amount)
	return ethereum.CallMsg{From: s.signer.Address(), To: l.Token, Value: new(big.Int), Data: data}
}

func (s *Service) gasLimit(est uint64) uint64 { return est + est*s.cfg.GasBuffer/100 }

func (s *Service) ipHash(ip string) string {
	key := "unknown"
	if parsed := net.ParseIP(strings.TrimSpace(ip)); parsed != nil {
		if v4 := parsed.To4(); v4 != nil {
			key = v4.String()
		} else {
			// One /64 is one client: IPv6 hosts get whole /64s.
			key = parsed.Mask(net.CIDRMask(64, 128)).String() + "/64"
		}
	}
	return hashHex(append(append([]byte{}, s.store.salt...), []byte("ip\x00"+key)...))[:32]
}

func hashHex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// await waits for the drip to finish, at most RespondWithin, and returns a snapshot.
func (s *Service) await(ctx context.Context, id string) *Record {
	s.mu.Lock()
	ch := s.done[id]
	s.mu.Unlock()
	if ch != nil {
		t := time.NewTimer(s.cfg.RespondWithin)
		select {
		case <-ch:
		case <-t.C:
		case <-ctx.Done():
		}
		t.Stop()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.store.Get(id).clone()
}

// ---------------------------------------------------------------------------------------------------------------
// Worker: one drip, one transfer, one nonce at a time.
// ---------------------------------------------------------------------------------------------------------------

// Run resumes pending drips, oldest first, then serves the queue until ctx ends. Every ResumeEvery it retries pending
// drips, such as those held back while the drip was paused.
func (s *Service) Run(ctx context.Context) {
	s.resumePending(ctx, true)
	t := time.NewTicker(s.cfg.ResumeEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case id := <-s.queue:
			s.process(ctx, id)
		case <-t.C:
			s.resumePending(ctx, false)
			s.reconcile(ctx)
		}
	}
}

func (s *Service) resumePending(ctx context.Context, startup bool) {
	s.mu.Lock()
	var pending []string
	for _, rec := range s.store.All() {
		if rec.Status == StatusPending {
			pending = append(pending, rec.ID)
		}
	}
	paused := s.availabilityLocked() != nil
	s.mu.Unlock()
	if len(pending) == 0 || (paused && !startup) {
		return
	}
	if startup {
		s.log.Info("drip resuming pending drips", "count", len(pending), "paused", paused)
	}
	for _, id := range pending {
		s.process(ctx, id)
	}
}

// process advances one drip as far as it can. Transfers already broadcast are always followed to a receipt, but no
// new transfer is signed while the drip is disabled or paused: the drip stays pending and resumes when switched back
// on.
func (s *Service) process(ctx context.Context, id string) {
	s.mu.Lock()
	rec := s.store.Get(id)
	if rec == nil || rec.Status != StatusPending {
		s.mu.Unlock()
		return
	}
	n := len(rec.Legs)
	s.mu.Unlock()
	for i := 0; i < n; i++ {
		for {
			if ctx.Err() != nil {
				return
			}
			s.mu.Lock()
			status := rec.Legs[i].Status
			parked := status == LegSent && rec.Legs[i].BroadcastAt.IsZero()
			off := s.availabilityLocked()
			s.mu.Unlock()
			switch status {
			case LegPlanned:
				if off != nil {
					s.log.Warn("drip held: not signing while switched off", "id", rec.ID, "reason", off.Code)
					return
				}
				if held := s.signSend(ctx, rec, i); held != "" {
					s.log.Warn("drip held: not signing or broadcasting", "id", rec.ID, "asset", rec.Legs[i].Asset, "reason", held)
					return
				}
			case LegSent:
				if parked {
					// Signed and recorded but never handed to the node (a pause landed just before the broadcast, or
					// the process stopped there). Send those exact bytes, at the same nonce, once switched back on.
					if held := s.broadcast(ctx, rec, i); held != "" {
						s.log.Warn("drip held: recorded transfer not broadcast while switched off", "id", rec.ID, "asset", rec.Legs[i].Asset, "reason", held)
						return
					}
					continue
				}
				s.awaitLeg(ctx, rec, i)
			}
			s.mu.Lock()
			fin := rec.Legs[i].terminal()
			s.mu.Unlock()
			if fin {
				break
			}
		}
	}
	s.mu.Lock()
	rec.Status = finalStatus(rec.Legs)
	s.persistLocked(rec)
	if ch := s.done[id]; ch != nil {
		close(ch)
		delete(s.done, id)
	}
	args := []any{"id", rec.ID, "status", rec.Status, "address", rec.Address.Hex()}
	for _, l := range rec.Legs {
		args = append(args, l.Asset, units.Format(l.Amount, l.Decimals)+" "+l.Status+" "+l.TxHash)
	}
	s.mu.Unlock()
	s.log.Info("drip finished", args...)
}

// finalStatus classifies a drip whose transfers are all terminal.
func finalStatus(legs []*Leg) string {
	var confirmed, unknown, reverted int
	for _, l := range legs {
		switch l.Status {
		case LegConfirmed:
			confirmed++
		case LegUnknown:
			unknown++
		case LegReverted:
			reverted++
		}
	}
	switch {
	case confirmed == len(legs):
		return StatusConfirmed
	case confirmed > 0:
		return StatusPartial
	case unknown > 0:
		return StatusUnknown // nothing confirmed, but something may have executed
	case reverted > 0:
		return StatusReverted // mined, cost gas, paid nothing
	default:
		return StatusFailed // nothing was ever broadcast
	}
}

func (s *Service) persistLocked(rec *Record) {
	rec.UpdatedAt = s.now()
	if err := s.store.Put(rec); err != nil {
		s.log.Error("drip store write failed", "id", rec.ID, "err", err)
	}
}

// legError counts a failed attempt to sign or send, and fails the transfer after MaxAttempts.
func (s *Service) legError(ctx context.Context, rec *Record, i int, msg string) {
	s.mu.Lock()
	l := rec.Legs[i]
	l.Attempts++
	l.Error = s.clean(msg)
	if l.Attempts >= s.cfg.MaxAttempts {
		s.giveUpLocked(l)
	}
	s.persistLocked(rec)
	failed, attempts, errText, status := l.terminal(), l.Attempts, l.Error, l.Status
	s.mu.Unlock()
	s.log.Warn("drip transfer error", "id", rec.ID, "asset", l.Asset, "attempt", attempts, "status", status, "err", errText)
	if !failed {
		sleep(ctx, 5*s.cfg.PollInterval)
	}
}

// signSend signs one planned transfer, records it, and broadcasts it. It returns a non-empty reason when it held the
// transfer back: without signing (the kill switch went on, the hot wallet is at its floor, or another transfer owns an
// unsent nonce), the transfer stays planned; after recording (the kill switch went on just before the broadcast), it
// stays parked. Either way the drip stays pending and the worker tries again later.
func (s *Service) signSend(ctx context.Context, rec *Record, i int) (held string) {
	s.mu.Lock()
	l := rec.Legs[i]
	msg := s.callMsg(rec.Address, l)
	s.mu.Unlock()

	gas, err := s.chain.EstimateGas(ctx, msg)
	if err != nil {
		s.legError(ctx, rec, i, "estimate gas: "+err.Error())
		return ""
	}
	limit := s.gasLimit(gas)
	if limit > s.cfg.MaxGasPerTx {
		s.legError(ctx, rec, i, fmt.Sprintf("gas limit %d above cap %d", limit, s.cfg.MaxGasPerTx))
		return ""
	}
	price, err := s.chain.SuggestGasPrice(ctx)
	if err != nil {
		s.legError(ctx, rec, i, "gas price: "+err.Error())
		return ""
	}
	if price.Cmp(s.cfg.MaxFeePerGas) > 0 {
		s.legError(ctx, rec, i, "gas price "+price.String()+" above cap")
		return ""
	}
	// Admission reserved gas at the price it saw; this signature may cost more. Re-check the balance floor with this
	// transfer's actual worst-case cost, and hold rather than sign below it.
	bal, err := s.chain.BalanceAt(ctx, s.signer.Address(), nil)
	if err != nil {
		s.legError(ctx, rec, i, "hot balance: "+err.Error())
		return ""
	}
	cost := new(big.Int).Mul(price, new(big.Int).SetUint64(limit))
	cost.Add(cost, msg.Value)
	if new(big.Int).Sub(bal, cost).Cmp(s.cfg.MinBalance) < 0 {
		return "low-balance"
	}
	// A transfer keeps the nonce of its first signature for every later attempt, so at most one of its signatures can
	// ever execute.
	s.mu.Lock()
	pinned := l.PinnedNonce
	s.mu.Unlock()
	var nonce uint64
	if pinned != nil {
		nonce = *pinned
	} else {
		// Another drip's transfer that owns a nonce but is not in the node's pool (parked before its broadcast, or
		// dropped and held before its re-signature) is invisible to PendingNonceAt. A fresh signature now could take
		// that nonce, so hold until the worker has sent it (oldest pending drips are resumed first).
		s.mu.Lock()
		reserved := s.nonceReservedLocked(l)
		s.mu.Unlock()
		if reserved {
			return "nonce-reserved"
		}
		pn, err := s.chain.PendingNonceAt(ctx, s.signer.Address())
		if err != nil {
			s.legError(ctx, rec, i, "nonce: "+err.Error())
			return ""
		}
		s.mu.Lock()
		nonce = max(pn, s.nextNonce)
		s.mu.Unlock()
	}
	tx := types.NewTx(&types.LegacyTx{Nonce: nonce, GasPrice: price, Gas: limit, To: msg.To, Value: msg.Value, Data: msg.Data})
	// The kill switch may have gone on during the reads above. Check it again just before signing, and again (under
	// the same lock as the record) just before the transaction is recorded for broadcast.
	s.mu.Lock()
	off := s.availabilityLocked()
	s.mu.Unlock()
	if off != nil {
		return off.Code
	}
	signed, err := s.signer.SignTx(tx)
	if err != nil {
		s.legError(ctx, rec, i, "sign failed")
		return ""
	}
	raw, err := signed.MarshalBinary()
	if err != nil {
		s.legError(ctx, rec, i, "encode failed")
		return ""
	}

	// Record the signed transaction before it can reach the network: a crash after this point resumes by waiting for
	// this exact transaction, never by signing another one for the same transfer.
	s.mu.Lock()
	if off := s.availabilityLocked(); off != nil {
		s.mu.Unlock()
		return off.Code // never recorded, never broadcast: the signature is discarded
	}
	// BroadcastAt stays zero until the transaction is handed to the node: a recorded transfer without it is parked.
	l.Status, l.Nonce, l.TxHash, l.RawTx, l.BroadcastAt, l.Error = LegSent, &nonce, signed.Hash().Hex(), hexutilEncode(raw), time.Time{}, ""
	l.PinnedNonce = &nonce
	l.Attempts++
	rec.UpdatedAt = s.now()
	if err := s.store.Put(rec); err != nil {
		l.Status, l.Nonce, l.TxHash, l.RawTx, l.BroadcastAt, l.PinnedNonce = LegPlanned, nil, "", "", time.Time{}, pinned
		l.Attempts--
		s.mu.Unlock()
		s.legError(ctx, rec, i, "store write failed; not broadcast")
		return ""
	}
	s.mu.Unlock()
	s.log.Info("drip transfer signed", "id", rec.ID, "address", rec.Address.Hex(), "asset", l.Asset,
		"amount", units.Format(l.Amount, l.Decimals), "nonce", nonce, "tx", signed.Hash().Hex(), "gas", limit,
		"gasPriceWei", price.String())
	if s.afterRecord != nil {
		s.afterRecord()
	}
	return s.broadcast(ctx, rec, i)
}

// broadcast sends a recorded transfer's signed bytes. The kill switch is checked once more, after the record was
// written and immediately before SendTransaction: if it went on, nothing is sent, the transfer stays parked (sent
// status, BroadcastAt zero, the same nonce and bytes), the drip stays pending, and it returns the reason. Once switched
// back on, process calls broadcast again with the same bytes; a parked transfer is never taken as dropped, never signed
// again, and only ever has the one hash.
func (s *Service) broadcast(ctx context.Context, rec *Record, i int) (held string) {
	s.mu.Lock()
	l := rec.Legs[i]
	if off := s.availabilityLocked(); off != nil {
		s.mu.Unlock()
		return off.Code
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(l.RawTx, "0x"))
	var signed types.Transaction
	if err == nil {
		err = signed.UnmarshalBinary(raw)
	}
	if err != nil || signed.Hash().Hex() != l.TxHash {
		// Cannot happen for a record this build wrote. Never re-sign: the transfer may still be sent later by hand.
		l.Status, l.Error = LegUnknown, "recorded transaction unreadable; never broadcast by the drip, never signed again"
		s.persistLocked(rec)
		s.mu.Unlock()
		s.log.Error("drip recorded transaction unreadable", "id", rec.ID, "asset", l.Asset, "tx", l.TxHash)
		return ""
	}
	// Set in memory only until the send returns: a crash in between leaves the record parked, and the restart sends
	// the same bytes again, which can execute at most once.
	l.BroadcastAt = s.now()
	s.mu.Unlock()

	sendErr := s.chain.SendTransaction(ctx, &signed)
	s.log.Info("drip transfer sent", "id", rec.ID, "address", rec.Address.Hex(), "asset", l.Asset,
		"nonce", signed.Nonce(), "tx", signed.Hash().Hex(), "sendErr", s.errString(sendErr))
	s.mu.Lock()
	if sendErr != nil {
		// The node may hold it anyway. awaitLeg decides from receipts, never from this error.
		l.Error = s.clean("send: " + sendErr.Error())
	}
	s.persistLocked(rec)
	s.mu.Unlock()
	return ""
}

// nonceReservedLocked reports whether a transfer other than l owns a nonce that may not be in the node's pool: one
// recorded and not yet finished (parked, or broadcast and awaiting its receipt), or one dropped and waiting to be
// signed again at its pinned nonce.
func (s *Service) nonceReservedLocked(l *Leg) bool {
	for _, rec := range s.store.All() {
		if rec.Status != StatusPending {
			continue
		}
		for _, o := range rec.Legs {
			if o != l && (o.Status == LegSent || (o.Status == LegPlanned && o.PinnedNonce != nil)) {
				return true
			}
		}
	}
	return false
}

// awaitLeg polls for the transfer's receipt. Past DropAfter after the broadcast with no receipt (past Hedera's validity
// window, so that signature can no longer execute), it reads the hot wallet's mined nonce on two consecutive polls:
//
//   - still at or below the transfer's nonce: nothing used it, so the transfer is signed again at that same nonce. If
//     the reads lag and the old signature did execute, the new one cannot.
//   - above it: the nonce was used, by this transfer (its receipt lagging) or by another signer. This transfer can
//     never execute again, so it is marked unknown (possibly paid) and never signed again, and the worker moves on.
//     Later transfers sign at the chain's next nonce, which cannot conflict with it. The reconciler upgrades it if a
//     receipt appears.
//
// One transfer therefore holds the queue for at most DropAfter plus a few polls per signature.
func (s *Service) awaitLeg(ctx context.Context, rec *Record, i int) {
	s.mu.Lock()
	l := rec.Legs[i]
	hash := common.HexToHash(l.TxHash)
	nonce := *l.Nonce
	broadcastAt := l.BroadcastAt
	s.mu.Unlock()
	freeSeen, usedSeen := 0, 0
	for ctx.Err() == nil {
		rc, err := s.chain.TransactionReceipt(ctx, hash)
		if err == nil && rc != nil {
			s.mu.Lock()
			applyReceipt(l, rc)
			s.bumpNonceLocked(nonce)
			s.persistLocked(rec)
			s.mu.Unlock()
			return
		}
		notFound := err == nil || errors.Is(err, ethereum.NotFound)
		if !notFound {
			freeSeen, usedSeen = 0, 0
		} else if s.now().Sub(broadcastAt) >= s.cfg.DropAfter {
			mined, nerr := s.chain.NonceAt(ctx, s.signer.Address(), nil)
			switch {
			case nerr != nil:
				freeSeen, usedSeen = 0, 0
			case mined > nonce:
				freeSeen = 0
				if usedSeen++; usedSeen >= 2 {
					s.mu.Lock()
					l.Status, l.Error = LegUnknown, fmt.Sprintf("nonce %d was used but no receipt for this transaction appeared; never signed again", nonce)
					s.bumpNonceLocked(nonce)
					s.persistLocked(rec)
					s.mu.Unlock()
					s.log.Error("drip transfer unknown: nonce used without a receipt; possibly paid", "id", rec.ID, "asset", l.Asset, "tx", hash.Hex(), "nonce", nonce, "minedNonce", mined)
					return
				}
			default:
				usedSeen = 0
				if freeSeen++; freeSeen >= 2 {
					s.mu.Lock()
					l.Dropped = append(l.Dropped, l.TxHash)
					l.Nonce, l.TxHash, l.RawTx = nil, "", ""
					l.Status = LegPlanned
					if l.Attempts >= s.cfg.MaxAttempts {
						s.giveUpLocked(l)
					}
					attempts, status := l.Attempts, l.Status
					s.persistLocked(rec)
					s.mu.Unlock()
					s.log.Warn("drip transfer dropped", "id", rec.ID, "asset", l.Asset, "tx", hash.Hex(),
						"nonce", nonce, "minedNonce", mined, "attempts", attempts, "status", status)
					return
				}
			}
		}
		sleep(ctx, s.cfg.PollInterval)
	}
}

// giveUpLocked ends a transfer out of attempts. One that was ever broadcast may have executed although every read says
// otherwise, so it is unknown (possibly paid), never failed.
func (s *Service) giveUpLocked(l *Leg) {
	if l.everBroadcast() {
		l.Status = LegUnknown
		l.Error = fmt.Sprintf("no receipt after %d attempts; possibly paid, never signed again", l.Attempts)
		return
	}
	l.Status = LegFailed
}

func applyReceipt(l *Leg, rc *types.Receipt) {
	l.GasUsed = rc.GasUsed
	if rc.BlockNumber != nil {
		l.Block = rc.BlockNumber.Uint64()
	}
	if rc.Status == types.ReceiptStatusSuccessful {
		l.Status, l.Error = LegConfirmed, ""
	} else {
		l.Status, l.Error = LegReverted, "transaction reverted"
	}
}

// reconcileWindow is how long after a drip's last change the reconciler keeps looking for receipts of its unknown
// transfers.
const reconcileWindow = 48 * time.Hour

// reconcile looks up every hash ever signed for unknown transfers, including those of a drip still pending (for
// example held while paused). When one has a receipt, the transfer takes that outcome, and a finished drip is
// classified again. It only reads the chain; it never signs.
func (s *Service) reconcile(ctx context.Context) {
	type item struct {
		rec *Record
		leg *Leg
		hs  []string
	}
	var todo []item
	s.mu.Lock()
	now := s.now()
	for _, rec := range s.store.All() {
		if now.Sub(rec.UpdatedAt) > reconcileWindow {
			continue
		}
		for _, l := range rec.Legs {
			if l.Status == LegUnknown {
				todo = append(todo, item{rec, l, l.hashes()})
			}
		}
	}
	s.mu.Unlock()
	for _, it := range todo {
		for _, h := range it.hs {
			rc, err := s.chain.TransactionReceipt(ctx, common.HexToHash(h))
			if err != nil || rc == nil {
				continue
			}
			s.mu.Lock()
			applied := it.leg.Status == LegUnknown
			if applied {
				applyReceipt(it.leg, rc)
				it.leg.TxHash = h
				if it.rec.Status != StatusPending {
					it.rec.Status = finalStatus(it.rec.Legs)
				}
				s.persistLocked(it.rec)
			}
			id, asset, legStatus, dripStatus := it.rec.ID, it.leg.Asset, it.leg.Status, it.rec.Status
			s.mu.Unlock()
			if applied {
				s.log.Info("drip transfer reconciled", "id", id, "asset", asset, "tx", h, "status", legStatus, "drip", dripStatus)
			}
			break
		}
	}
}

func (s *Service) bumpNonceLocked(n uint64) {
	if n+1 > s.nextNonce {
		s.nextNonce = n + 1
	}
}

func sleep(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}

func (s *Service) errString(err error) string {
	if err == nil {
		return ""
	}
	return s.clean(err.Error())
}

// bounded caps error text from RPC nodes, which can echo large untrusted bodies.
func bounded(s string) string {
	const n = 300
	if len(s) <= n {
		return s
	}
	return s[:n] + "...(truncated)"
}

func hexutilEncode(b []byte) string { return "0x" + hex.EncodeToString(b) }

// ---------------------------------------------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------------------------------------------

// poolTTL is how long the status endpoint reuses the hot wallet's balances.
const poolTTL = 30 * time.Second

func (s *Service) storePool(native *big.Int, tokens map[common.Address]*big.Int) {
	s.cacheMu.Lock()
	s.cache = &poolState{at: s.now(), native: native, tokens: tokens}
	s.cacheMu.Unlock()
}

func (s *Service) cachedPool() *poolState {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	if c := s.cache; c != nil && s.now().Sub(c.at) < poolTTL {
		return c
	}
	return nil
}

func (s *Service) pool(ctx context.Context) (*poolState, error) {
	if c := s.cachedPool(); c != nil {
		return c, nil
	}
	// One refresh at a time: concurrent cold status reads wait for it instead of each reading the chain.
	s.poolRefresh.Lock()
	defer s.poolRefresh.Unlock()
	if c := s.cachedPool(); c != nil {
		return c, nil
	}
	hot := s.signer.Address()
	native, err := s.chain.BalanceAt(ctx, hot, nil)
	if err != nil {
		return nil, err
	}
	tokens := map[common.Address]*big.Int{}
	for _, t := range s.cfg.Tokens {
		b, err := s.tokenBalance(ctx, t.Address, hot)
		if err != nil {
			return nil, err
		}
		tokens[t.Address] = b
	}
	s.storePool(native, tokens)
	return &poolState{native: native, tokens: tokens}, nil
}

// StatusResult is GET /v1/drip/status.
type StatusResult struct {
	Enabled        bool
	Reason         string
	Address        *common.Address
	Eligible       bool
	EligibleReason string
	NextEligibleAt time.Time
	LastDrip       *Record
}

// Status reports whether the drip is on and, for addr, whether it may receive a drip now.
func (s *Service) Status(ctx context.Context, addr *common.Address, clientIP string) StatusResult {
	out := StatusResult{Enabled: true, Address: addr}
	s.mu.Lock()
	if r := s.availabilityLocked(); r != nil {
		out.Enabled, out.Reason = false, r.Code
	}
	s.mu.Unlock()
	if out.Enabled {
		if p, err := s.pool(ctx); err != nil {
			out.Enabled, out.Reason = false, "chain-unavailable"
		} else {
			minNeed := new(big.Int).Add(s.cfg.MinBalance, s.cfg.NativeAmount)
			if p.native.Cmp(minNeed) < 0 {
				out.Enabled, out.Reason = false, "low-balance"
			}
			for _, t := range s.cfg.Tokens {
				if b := p.tokens[t.Address]; out.Enabled && (b == nil || b.Cmp(t.Amount) < 0) {
					out.Enabled, out.Reason = false, "pool-empty"
				}
			}
		}
	}
	if addr == nil {
		return out
	}
	ipKey := s.ipHash(clientIP)
	now := s.now()
	s.mu.Lock()
	for _, rec := range s.store.All() {
		if rec.Address == *addr {
			out.LastDrip = rec.clone()
		}
	}
	var r *Refusal
	if s.cfg.Refuse[*addr] || systemAddress(*addr) {
		r = refuse(403, "refused-address", "")
	} else if r = s.cooldownLocked(*addr, ipKey, now); r == nil {
		r = s.capLocked(s.cfg.NativeAmount, now)
	}
	s.mu.Unlock()
	if r == nil && out.Enabled && s.isContract(ctx, *addr) {
		r = refuse(403, "contract-address", "")
	}
	switch {
	case r != nil:
		out.EligibleReason, out.NextEligibleAt = r.Code, r.NextEligibleAt
	case !out.Enabled:
		out.EligibleReason = out.Reason
	default:
		out.Eligible = true
	}
	return out
}

// codeTTL is how long the status endpoint reuses an address's code check; maxCodeCache bounds the table.
const (
	codeTTL      = 10 * time.Minute
	maxCodeCache = 10_000
)

// isContract reports whether addr held code at the last check within codeTTL. It is advisory: a read error counts as
// not a contract, and POST /v1/drip checks the chain itself.
func (s *Service) isContract(ctx context.Context, addr common.Address) bool {
	now := s.now()
	s.codeMu.Lock()
	e, ok := s.codeCache[addr]
	s.codeMu.Unlock()
	if ok && now.Sub(e.at) < codeTTL {
		return e.contract
	}
	code, err := s.chain.CodeAt(ctx, addr, nil)
	if err != nil {
		return false
	}
	s.codeMu.Lock()
	defer s.codeMu.Unlock()
	if len(s.codeCache) >= maxCodeCache {
		for a, x := range s.codeCache {
			if now.Sub(x.at) >= codeTTL {
				delete(s.codeCache, a)
			}
		}
		if len(s.codeCache) >= maxCodeCache {
			clear(s.codeCache)
		}
	}
	s.codeCache[addr] = codeEntry{contract: len(code) > 0, at: now}
	return len(code) > 0
}
