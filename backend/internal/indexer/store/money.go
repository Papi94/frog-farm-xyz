package store

import (
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"sort"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/money"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Money facts (PLAN 2.6). The store keeps, per vault, the raw ERC-20 Transfer logs in which the vault is the sender
// or the recipient and its Withdrawn events, next to the Executed and OwnerCallExecuted events it already has. The
// cashflows, balances, and money summary are computed from them by the pure package indexer/money on every read, so
// a replay of the log gives the same answers as live indexing, whatever order the facts arrived in.
//
// Transfer logs and Withdrawn events reach the store in two ways: in chain batches, which say which tokens they cover
// (ChainBatch.CoversTokens and CoversWithdrawn), and in transfer backfill records for ranges indexed before a token
// was tracked (or before this code existed). Coverage records, per token and for Withdrawn, the first block not yet
// covered, contiguously from the first vault's creation block (moneyBase); a summary of a vault whose tokens are not
// covered up to the cursor is marked partial with history-incomplete. Facts are deduplicated by (block, log index), so a backfill may overlap.
//
// Two more records cache chain reads that are not logs: tokenMeta (a token's symbol and decimals, read once) and
// round (Chainlink rounds of a feed, walked once by follow.RoundWalker).

// TransferTopic is topic 0 of the ERC-20 Transfer event.
var TransferTopic = crypto.Keccak256Hash([]byte("Transfer(address,address,uint256)"))

// WithdrawnTopic is topic 0 of FrogVault.Withdrawn.
var WithdrawnTopic = vault.ABI.Events[evWithdrawn].ID

// Partial pricing reasons the store adds to the money ones.
const (
	// ReasonHistoryIncomplete: a token's transfer history, or the Withdrawn history, is still being backfilled.
	ReasonHistoryIncomplete = "history-incomplete"
	// ReasonTokenMetaMissing: a token in the vault's facts has no readable decimals or symbol.
	ReasonTokenMetaMissing = "token-meta-missing"
)

// Token metadata statuses.
const (
	MetaOK = "ok"
	// MetaUnreadable means decimals() reverted or returned a value above 36: the token cannot be valued.
	MetaUnreadable = "unreadable"
)

// TokenMeta is a token's symbol and decimals as read from the chain. Symbol is reduced to the characters the read
// API allows, and "TOKEN" when nothing is left.
type TokenMeta struct {
	Token    common.Address `json:"token"`
	Symbol   string         `json:"symbol"`
	Decimals uint8          `json:"decimals"`
	Status   string         `json:"status"`
}

// RoundEntry is one Chainlink round: getRoundData's roundId, answer, and updatedAt.
type RoundEntry struct {
	RoundID   string `json:"roundId"`
	Answer    string `json:"answer"`
	UpdatedAt uint64 `json:"updatedAt"`
}

// RoundBatch is a run of rounds of one feed with the feed's decimals.
type RoundBatch struct {
	Feed     common.Address `json:"feed"`
	Decimals uint8          `json:"decimals"`
	Rounds   []RoundEntry   `json:"rounds"`
}

// TransferBatch is a backfilled range: every Transfer log of Tokens into or out of a known vault in blocks From to
// To, and, with Withdrawn, every vault Withdrawn event there. Logs are in chain order.
type TransferBatch struct {
	From      uint64           `json:"from"`
	To        uint64           `json:"to"`
	Tokens    []common.Address `json:"tokens,omitempty"`
	Withdrawn bool             `json:"withdrawn,omitempty"`
	Logs      []RawLog         `json:"logs,omitempty"`
}

type logKey struct {
	block uint64
	index uint
}

type vaultMoney struct {
	transfers   []money.Transfer
	withdrawals []money.Event
	seen        map[logKey]bool
	// firstTime is the block time of the vault's first transfer, per token.
	firstTime map[common.Address]uint64
}

type feedRounds struct {
	decimals uint8
	byID     map[string]RoundEntry
	// oldest and newest by updatedAt (then round ID); nil before the first round.
	oldest, newest *RoundEntry
}

type moneyState struct {
	start uint64
	// next is, per token, the first block whose transfers are not yet covered.
	next          map[common.Address]uint64
	withdrawnNext uint64
	hasWithdrawn  bool
	meta          map[common.Address]TokenMeta
	feeds         map[common.Address]*feedRounds
	// priced is configuration, not state: the tokens the indexer prices, set by SetPricing.
	priced map[common.Address]PricedToken
}

func (m *moneyState) init() {
	if m.next == nil {
		m.next = map[common.Address]uint64{}
		m.meta = map[common.Address]TokenMeta{}
		m.feeds = map[common.Address]*feedRounds{}
	}
}

// moneyBase is where the coverage of a key without any starts: the creation block of the first vault, or the start
// block before any vault exists. applyMoneyLog drops every log below its vault's creation block, so the blocks below
// the first vault hold no money facts and need no backfill. Vaults are added in chain order, so the first one in
// vaultOrder was created first, and its block never changes once it exists; a replay sees the same base at every
// record as live indexing did.
func (st *state) moneyBase() uint64 {
	base := st.money.start
	if len(st.vaultOrder) > 0 {
		base = max(base, st.vaults[st.vaultOrder[0]].CreatedBlock)
	}
	return base
}

// cover extends coverage by a range [from, to] that includes tokens' transfers and, with withdrawn, Withdrawn events.
// Coverage grows only contiguously: a range that starts after the first uncovered block leaves it unchanged.
func (st *state) cover(from, to uint64, tokens []common.Address, withdrawn bool) {
	m := &st.money
	m.init()
	base := st.moneyBase()
	extend := func(next uint64, has bool) (uint64, bool) {
		if !has {
			next = base
		}
		if next >= from && next <= to {
			return to + 1, true
		}
		return next, has
	}
	for _, t := range tokens {
		n, has := m.next[t]
		if n, has = extend(n, has); has {
			m.next[t] = n
		}
	}
	if withdrawn {
		m.withdrawnNext, m.hasWithdrawn = extend(m.withdrawnNext, m.hasWithdrawn)
	}
}

// applyMoneyLog records a Transfer log for each known vault it involves and a vault's Withdrawn event.
func (st *state) applyMoneyLog(l RawLog) {
	if len(l.Topics) == 0 {
		return
	}
	switch l.Topics[0] {
	case TransferTopic:
		if len(l.Topics) != 3 || len(l.Data) != 32 {
			return
		}
		from, err1 := topicAddress(l.Topics[1])
		to, err2 := topicAddress(l.Topics[2])
		if err1 != nil || err2 != nil {
			return
		}
		tr := money.Transfer{Token: l.Address, From: from, To: to, AmountRaw: new(big.Int).SetBytes(l.Data).String(),
			Loc: locOf(l)}
		for _, a := range []common.Address{from, to} {
			if v := st.vaults[a]; v != nil && l.Block >= v.CreatedBlock && v.money.add(l) {
				v.money.transfers = append(v.money.transfers, tr)
				if t, ok := v.money.firstTime[l.Address]; !ok || l.BlockTime < t {
					v.money.firstTime[l.Address] = l.BlockTime
				}
			}
			if from == to {
				break
			}
		}
	case WithdrawnTopic:
		v := st.vaults[l.Address]
		if v == nil || l.Block < v.CreatedBlock {
			return
		}
		vals, err := unpack(evWithdrawn, l, 3)
		if err != nil || len(vals) != 1 {
			return
		}
		token, err1 := topicAddress(l.Topics[1])
		to, err2 := topicAddress(l.Topics[2])
		amount, err3 := asBig(vals[0])
		if err1 != nil || err2 != nil || err3 != nil || !v.money.add(l) {
			return
		}
		v.money.withdrawals = append(v.money.withdrawals, money.Event{Kind: money.EventWithdrawn, Token: &token, To: &to,
			AmountRaw: amount.String(), Loc: locOf(l)})
	}
}

func (m *vaultMoney) add(l RawLog) bool {
	if m.seen == nil {
		m.seen = map[logKey]bool{}
		m.firstTime = map[common.Address]uint64{}
	}
	k := logKey{l.Block, l.Index}
	if m.seen[k] {
		return false
	}
	m.seen[k] = true
	return true
}

func locOf(l RawLog) money.Loc {
	return money.Loc{Block: l.Block, LogIndex: l.Index, TxHash: l.TxHash, Time: money.Unix(l.BlockTime)}
}

var symbolDropRE = regexp.MustCompile(`[^A-Za-z0-9.]`)

// SanitizeSymbol keeps the characters the read API allows in a symbol, at most 16, or returns "TOKEN".
func SanitizeSymbol(s string) string {
	s = symbolDropRE.ReplaceAllString(s, "")
	if len(s) > 16 {
		s = s[:16]
	}
	if s == "" {
		return "TOKEN"
	}
	return s
}

func checkMeta(m TokenMeta) error {
	if m.Token == (common.Address{}) || m.Symbol != SanitizeSymbol(m.Symbol) || m.Decimals > 36 ||
		(m.Status != MetaOK && m.Status != MetaUnreadable) {
		return errors.New("store: malformed token metadata")
	}
	return nil
}

func parseRounds(b RoundBatch) error {
	if b.Feed == (common.Address{}) || b.Decimals > 36 || len(b.Rounds) == 0 {
		return errors.New("store: malformed round batch")
	}
	for _, r := range b.Rounds {
		if _, ok := new(big.Int).SetString(r.RoundID, 10); !ok || r.RoundID[0] == '-' || r.RoundID[0] == '+' {
			return errors.New("store: malformed round ID")
		}
		if _, ok := new(big.Int).SetString(r.Answer, 10); !ok || r.Answer[0] == '+' {
			return errors.New("store: malformed round answer")
		}
	}
	return nil
}

func checkTransferBatch(b TransferBatch) error {
	if b.To < b.From || (len(b.Tokens) == 0 && !b.Withdrawn) {
		return errors.New("store: malformed transfer batch")
	}
	for i, l := range b.Logs {
		if l.Block < b.From || l.Block > b.To {
			return errors.New("store: transfer log outside the batch range")
		}
		if i > 0 && (l.Block < b.Logs[i-1].Block || (l.Block == b.Logs[i-1].Block && l.Index <= b.Logs[i-1].Index)) {
			return errors.New("store: transfer logs are not in chain order")
		}
	}
	return nil
}

func (st *state) applyMoneyRecord(rec record) error {
	st.money.init()
	switch rec.Type {
	case recTokenMeta:
		if rec.TokenMeta == nil {
			return errors.New("empty token metadata record")
		}
		if err := checkMeta(*rec.TokenMeta); err != nil {
			return err
		}
		st.money.meta[rec.TokenMeta.Token] = *rec.TokenMeta
	case recRound:
		if rec.Round == nil {
			return errors.New("empty round record")
		}
		if err := parseRounds(*rec.Round); err != nil {
			return err
		}
		st.addRounds(*rec.Round)
	case recTransfers:
		if rec.Transfers == nil {
			return errors.New("empty transfers record")
		}
		if err := checkTransferBatch(*rec.Transfers); err != nil {
			return err
		}
		st.applyTransfers(*rec.Transfers)
	}
	return nil
}

func (st *state) applyTransfers(b TransferBatch) {
	for _, l := range b.Logs {
		st.applyMoneyLog(l)
	}
	st.cover(b.From, b.To, b.Tokens, b.Withdrawn)
}

// addRounds adds the rounds not yet cached and returns how many were new. A round already cached keeps its first
// value.
func (st *state) addRounds(b RoundBatch) int {
	f := st.money.feeds[b.Feed]
	if f == nil {
		f = &feedRounds{decimals: b.Decimals, byID: map[string]RoundEntry{}}
		st.money.feeds[b.Feed] = f
	}
	n := 0
	for _, r := range b.Rounds {
		if _, ok := f.byID[r.RoundID]; ok {
			continue
		}
		f.byID[r.RoundID] = r
		n++
		e := r
		if f.oldest == nil || roundBefore(e, *f.oldest) {
			f.oldest = &e
		}
		if f.newest == nil || roundBefore(*f.newest, e) {
			f.newest = &e
		}
	}
	return n
}

func roundBefore(a, b RoundEntry) bool {
	if a.UpdatedAt != b.UpdatedAt {
		return a.UpdatedAt < b.UpdatedAt
	}
	x, _ := new(big.Int).SetString(a.RoundID, 10)
	y, _ := new(big.Int).SetString(b.RoundID, 10)
	return x.Cmp(y) < 0
}

// CommitTokenMeta stores a token's metadata once. A later commit for the same token is ignored.
func (s *Store) CommitTokenMeta(m TokenMeta) error {
	if err := checkMeta(m); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.st.money.init()
	if _, ok := s.st.money.meta[m.Token]; ok {
		return nil
	}
	if err := s.appendLocked(record{Type: recTokenMeta, TokenMeta: &m}); err != nil {
		return err
	}
	s.st.money.meta[m.Token] = m
	return nil
}

// CommitRounds stores the rounds of b that are not cached yet and returns how many it stored.
func (s *Store) CommitRounds(b RoundBatch) (int, error) {
	if err := parseRounds(b); err != nil {
		return 0, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.st.money.init()
	var fresh []RoundEntry
	seen := map[string]bool{}
	if f := s.st.money.feeds[b.Feed]; f != nil {
		if f.decimals != b.Decimals {
			return 0, fmt.Errorf("store: feed %s decimals changed from %d to %d", b.Feed.Hex(), f.decimals, b.Decimals)
		}
		for id := range f.byID {
			seen[id] = true
		}
	}
	for _, r := range b.Rounds {
		if !seen[r.RoundID] {
			seen[r.RoundID] = true
			fresh = append(fresh, r)
		}
	}
	if len(fresh) == 0 {
		return 0, nil
	}
	b.Rounds = fresh
	if err := s.appendLocked(record{Type: recRound, Round: &b}); err != nil {
		return 0, err
	}
	return s.st.addRounds(b), nil
}

// CommitTransfers stores a backfilled range. It must not reach past the cursor.
func (s *Store) CommitTransfers(b TransferBatch) error {
	if err := checkTransferBatch(b); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.st.cursor == nil || b.To > s.st.cursor.Block || b.From < s.meta.StartBlock {
		return errors.New("store: transfer backfill outside the indexed range")
	}
	if err := s.appendLocked(record{Type: recTransfers, Transfers: &b}); err != nil {
		return err
	}
	s.st.applyTransfers(b)
	return nil
}

// TokenMeta returns a token's stored metadata.
func (s *Store) TokenMeta(token common.Address) (TokenMeta, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	m, ok := s.st.money.meta[token]
	return m, ok
}

// Coverage returns the first block not yet covered for a token's transfers, or for the Withdrawn events with the
// zero address. Without coverage it returns the first vault's creation block (the start block before any vault).
func (s *Store) Coverage(token common.Address) uint64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.coverageLocked(token)
}

func (s *Store) coverageLocked(token common.Address) uint64 {
	m := &s.st.money
	if token == (common.Address{}) {
		if m.hasWithdrawn {
			return m.withdrawnNext
		}
		return s.st.moneyBase()
	}
	if n, ok := m.next[token]; ok {
		return n
	}
	return s.st.moneyBase()
}

// TrackedTokens returns every token named in a vault's TokenSet, a grant, or a Withdrawn event, in vault creation
// order and then event order, without duplicates. A token the owner withdrew is tracked so that the transfers that
// brought it into the vault are fetched too.
func (s *Store) TrackedTokens() []common.Address {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []common.Address
	seen := map[common.Address]bool{}
	add := func(a common.Address) {
		if !seen[a] && a != (common.Address{}) {
			seen[a] = true
			out = append(out, a)
		}
	}
	for _, va := range s.st.vaultOrder {
		v := s.st.vaults[va]
		for _, t := range v.tokenOrder {
			add(t)
		}
		for _, id := range v.grantOrder {
			add(v.grants[id].TokenIn)
			add(v.grants[id].TokenOut)
		}
		for _, w := range v.money.withdrawals {
			add(*w.Token)
		}
	}
	return out
}

// TokensInLogs returns the tokens named by TokenSet, GrantCreated, and Withdrawn logs among logs, in log order.
func TokensInLogs(logs []RawLog) []common.Address {
	var out []common.Address
	for _, l := range logs {
		if len(l.Topics) == 0 {
			continue
		}
		switch vaultEventByID[l.Topics[0]] {
		case evTokenSet, evWithdrawn:
			if len(l.Topics) >= 2 {
				if a, err := topicAddress(l.Topics[1]); err == nil {
					out = append(out, a)
				}
			}
		case evGrantCreated:
			if vals, err := unpack(evGrantCreated, l, 4); err == nil && len(vals) == 6 {
				for _, v := range vals[:2] {
					if a, err := asAddress(v); err == nil {
						out = append(out, a)
					}
				}
			}
		}
	}
	return out
}

// EarliestTransfer returns the earliest block time of a transfer of any of tokens into or out of any vault.
func (s *Store) EarliestTransfer(tokens []common.Address) (uint64, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var best uint64
	found := false
	for _, v := range s.st.vaults {
		for _, t := range tokens {
			if x, ok := v.money.firstTime[t]; ok && (!found || x < best) {
				best, found = x, true
			}
		}
	}
	return best, found
}

// FeedSpan returns a feed's decimals and its oldest and newest cached rounds.
func (s *Store) FeedSpan(feed common.Address) (decimals uint8, oldest, newest RoundEntry, ok bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	f := s.st.money.feeds[feed]
	if f == nil || f.oldest == nil {
		return 0, RoundEntry{}, RoundEntry{}, false
	}
	return f.decimals, *f.oldest, *f.newest, true
}

// Rounds returns a feed's cached rounds, oldest first.
func (s *Store) Rounds(feed common.Address) []money.Round {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.roundsLocked(feed)
}

func (s *Store) roundsLocked(feed common.Address) []money.Round {
	f := s.st.money.feeds[feed]
	if f == nil {
		return nil
	}
	out := make([]money.Round, 0, len(f.byID))
	for _, r := range f.byID {
		out = append(out, money.Round{Feed: feed, RoundID: r.RoundID, Answer: r.Answer, Decimals: f.decimals,
			UpdatedAt: money.Unix(r.UpdatedAt)})
	}
	sort.Slice(out, func(i, j int) bool {
		return roundBefore(RoundEntry{RoundID: out[i].RoundID, UpdatedAt: uint64(out[i].UpdatedAt)},
			RoundEntry{RoundID: out[j].RoundID, UpdatedAt: uint64(out[j].UpdatedAt)})
	})
	return out
}

// MoneyFacts are a vault's money facts in chain order.
type MoneyFacts struct {
	Transfers []money.Transfer
	// Events are the vault's Executed, Withdrawn, and OwnerCallExecuted events.
	Events []money.Event
}

// MoneyFacts returns a vault's transfers and events.
func (s *Store) MoneyFacts(addr common.Address) (MoneyFacts, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[addr]
	if v == nil {
		return MoneyFacts{}, false
	}
	return factsOf(v), true
}

func factsOf(v *vaultState) MoneyFacts {
	f := MoneyFacts{Transfers: append([]money.Transfer{}, v.money.transfers...)}
	for _, e := range v.executions {
		in, out := e.TokenIn, e.TokenOut
		f.Events = append(f.Events, money.Event{Kind: money.EventExecuted, TokenIn: &in, TokenOut: &out,
			AmountIn: e.AmountIn, AmountOut: e.AmountOut, GrantID: e.GrantID,
			Loc: money.Loc{Block: e.Block, LogIndex: e.LogIndex, TxHash: e.TxHash, Time: money.Unix(e.BlockTime)}})
	}
	f.Events = append(f.Events, v.money.withdrawals...)
	for _, c := range v.ownerCalls {
		target := c.Target
		f.Events = append(f.Events, money.Event{Kind: money.EventOwnerCall, Target: &target,
			Loc: money.Loc{Block: c.Block, LogIndex: c.LogIndex, TxHash: c.TxHash, Time: money.Unix(c.BlockTime)}})
	}
	sort.SliceStable(f.Transfers, func(i, j int) bool { return locBefore(f.Transfers[i].Loc, f.Transfers[j].Loc) })
	sort.SliceStable(f.Events, func(i, j int) bool { return locBefore(f.Events[i].Loc, f.Events[j].Loc) })
	return f
}

func locBefore(a, b money.Loc) bool {
	if a.Block != b.Block {
		return a.Block < b.Block
	}
	return a.LogIndex < b.LogIndex
}

// Cashflows returns a vault's external deposits and withdrawals in chain order (money.Cashflows), counting only
// the vault's own tokens (vaultTokens).
func (s *Store) Cashflows(addr common.Address) ([]money.Cashflow, bool, error) {
	s.mu.RLock()
	v := s.st.vaults[addr]
	var f MoneyFacts
	if v != nil {
		f = s.ownFacts(v)
	}
	s.mu.RUnlock()
	if v == nil {
		return nil, false, nil
	}
	flows, err := money.Cashflows(addr, f.Transfers, f.Events)
	return flows, true, err
}

// SetPricing sets the tokens the indexer prices. It is configuration: call it once after Open.
func (s *Store) SetPricing(tokens []PricedToken) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.st.money.init()
	s.st.money.priced = map[common.Address]PricedToken{}
	for _, t := range tokens {
		s.st.money.priced[t.Token] = t
	}
}

// ownFacts are a vault's facts restricted to its own tokens: the priced tokens, the tokens of its TokenSet events
// and grants, and the tokens it withdrew. Anyone can emit a Transfer from a token contract some other owner chose to
// track, so a transfer of a token unrelated to the vault is not one of its facts.
func (s *Store) ownFacts(v *vaultState) MoneyFacts {
	f := factsOf(v)
	own := map[common.Address]bool{}
	for t := range s.st.money.priced {
		own[t] = true
	}
	for _, t := range v.tokenOrder {
		own[t] = true
	}
	for _, id := range v.grantOrder {
		own[v.grants[id].TokenIn], own[v.grants[id].TokenOut] = true, true
	}
	for _, w := range v.money.withdrawals {
		own[*w.Token] = true
	}
	kept := f.Transfers[:0]
	for _, t := range f.Transfers {
		if own[t.Token] {
			kept = append(kept, t)
		}
	}
	f.Transfers = kept
	return f
}

// PricedToken is a token the indexer prices: its configured Chainlink USD feed and the feed's maximum age.
type PricedToken struct {
	Token        common.Address
	Feed         common.Address
	MaxStaleness uint64
}

// MoneyParams are what a money read needs besides the store: balanceOf and the native balance at the head, and the
// head's block time.
type MoneyParams struct {
	Balances map[common.Address]*big.Int
	Native   money.Native
	Now      uint64
}

// MoneyInput assembles money.Input for a vault: its facts; a token entry for every token in its facts or balances,
// in the order the vault's TokenSet named them and then by first fact; the cached rounds of their feeds; and the
// params. A token without readable metadata gets symbol TOKEN, no feed, and the partial reason token-meta-missing;
// a token whose history is not covered up to the cursor adds history-incomplete.
func (s *Store) MoneyInput(addr common.Address, p MoneyParams) (money.Input, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[addr]
	if v == nil {
		return money.Input{}, false
	}
	return s.moneyInputLocked(v, p), true
}

// moneyInputLocked is MoneyInput for a vault the caller holds the read lock for.
func (s *Store) moneyInputLocked(v *vaultState, p MoneyParams) money.Input {
	addr := v.Address
	f := s.ownFacts(v)
	in := money.Input{Vault: addr, Transfers: f.Transfers, Events: f.Events, Native: p.Native, Now: money.Unix(p.Now),
		Balances: map[common.Address]string{}}
	// Order: the vault's TokenSet order, then the first fact naming each other token, then tokens known only from
	// Balances in address order, so map iteration cannot change the result.
	relevant := map[common.Address]bool{}
	for _, t := range f.Transfers {
		relevant[t.Token] = true
	}
	for _, e := range f.Events {
		for _, a := range []*common.Address{e.TokenIn, e.TokenOut, e.Token} {
			if a != nil {
				relevant[*a] = true
			}
		}
	}
	var rest []common.Address
	for t, b := range p.Balances {
		if b != nil && b.Sign() > 0 && !relevant[t] {
			rest = append(rest, t)
		}
		if b != nil && b.Sign() > 0 {
			relevant[t] = true
		}
	}
	sort.Slice(rest, func(i, j int) bool { return rest[i].Cmp(rest[j]) < 0 })
	var order []common.Address
	seen := map[common.Address]bool{}
	add := func(a common.Address) {
		if relevant[a] && !seen[a] {
			seen[a] = true
			order = append(order, a)
		}
	}
	for _, t := range v.tokenOrder {
		add(t)
	}
	for _, t := range f.Transfers {
		add(t.Token)
	}
	for _, e := range f.Events {
		for _, a := range []*common.Address{e.TokenIn, e.TokenOut, e.Token} {
			if a != nil {
				add(*a)
			}
		}
	}
	for _, t := range rest {
		add(t)
	}
	priced := s.st.money.priced
	why := map[string]bool{}
	feeds := map[common.Address]bool{}
	var cursor uint64
	if s.st.cursor != nil {
		cursor = s.st.cursor.Block
	}
	for _, a := range order {
		tok := money.Token{Address: a, Symbol: "TOKEN"}
		if m, ok := s.st.money.meta[a]; ok && m.Status == MetaOK {
			tok.Symbol, tok.Decimals = m.Symbol, m.Decimals
			if pt, ok := priced[a]; ok {
				feed := pt.Feed
				tok.Feed, tok.MaxStaleness = &feed, pt.MaxStaleness
				feeds[feed] = true
			}
		} else {
			why[ReasonTokenMetaMissing] = true
		}
		if s.coverageLocked(a) <= cursor {
			why[ReasonHistoryIncomplete] = true
		}
		in.Tokens = append(in.Tokens, tok)
		if b := p.Balances[a]; b != nil {
			in.Balances[a] = b.String()
		}
	}
	if len(order) > 0 && s.coverageLocked(common.Address{}) <= cursor {
		why[ReasonHistoryIncomplete] = true
	}
	feedList := make([]common.Address, 0, len(feeds))
	for fd := range feeds {
		feedList = append(feedList, fd)
	}
	sort.Slice(feedList, func(i, j int) bool { return feedList[i].Cmp(feedList[j]) < 0 })
	for _, fd := range feedList {
		in.Rounds = append(in.Rounds, s.roundsLocked(fd)...)
	}
	for r := range why {
		in.ExtraPartialReasons = append(in.ExtraPartialReasons, r)
	}
	sort.Strings(in.ExtraPartialReasons)
	return in
}
