package store_test

import (
	"errors"
	"reflect"
	"strconv"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// Proposal tests run on it.VectorVault. Anvil account 1 is the operator of grants 1 and 2, account 2 its reporter,
// and account 3 a second operator with grant 3.
const (
	propOp      = 1
	propOp2     = 3
	propT0      = uint64(1_796_400_000)
	propBlockDt = uint64(2)
)

var roomy = store.ProposalLimits{OpenPerAgent: 5, OpenPerVault: 20, DailyPerAgent: 30}

type propEnv struct {
	t     *testing.T
	dir   string
	st    *store.Store
	block uint64
}

func newPropEnv(t *testing.T) *propEnv {
	t.Helper()
	e := &propEnv{t: t, dir: t.TempDir()}
	e.open()
	op, op2 := it.DevAddress(t, propOp), it.DevAddress(t, propOp2)
	spec := it.DefaultGrantSpec(propT0 + 30*86400)
	logs := []store.RawLog{it.VaultCreated(it.Factory, it.Owner, it.VectorVault, e.at(1, 0))}
	logs = append(logs, it.GrantCreatedSpec(t, it.VectorVault, 1, op, spec, e.at(1, 1))...)
	logs = append(logs, it.GrantCreatedSpec(t, it.VectorVault, 2, op, spec, e.at(1, 3))...)
	logs = append(logs, it.GrantCreatedSpec(t, it.VectorVault, 3, op2, spec, e.at(1, 5))...)
	e.commit(logs...)
	return e
}

func (e *propEnv) open() {
	st, err := store.Open(e.dir, store.Meta{ChainID: it.VectorChainID, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(func() { st.Close() })
	e.st = st
}

func (e *propEnv) reopen() {
	e.st.Close()
	e.open()
}

func blockTime(n uint64) uint64 { return propT0 + n*propBlockDt }

// at is log index i of block n, in a transaction per block.
func (e *propEnv) at(n uint64, i uint) it.At {
	return it.At{Block: n, Time: blockTime(n), Index: i, Tx: txOf(n)}
}

func txOf(n uint64) common.Hash { return crypto.Keccak256Hash([]byte{byte(n)}, []byte("tx")) }

// commit indexes the next block with logs.
func (e *propEnv) commit(logs ...store.RawLog) {
	e.t.Helper()
	e.block++
	if err := e.st.CommitChain(store.ChainBatch{From: e.block, To: e.block, ToHash: it.BlockHash(e.block), Logs: logs}, true); err != nil {
		e.t.Fatal(err)
	}
}

// next is log index i of the block commit indexes next.
func (e *propEnv) next(i uint) it.At { return e.at(e.block+1, i) }

type prop struct {
	operator, proposer int
	nonce              uint64
	payload            []byte
	based              uint64
	lifetime           uint64
}

func (e *propEnv) sign(p prop) byo.ProposalRequest {
	e.t.Helper()
	if p.proposer == 0 {
		p.proposer = p.operator
	}
	if p.lifetime == 0 {
		p.lifetime = 72 * 3600
	}
	return it.SignProposal(e.t, it.VectorChainID, it.ProposalSpec{
		Vault: it.VectorVault, Operator: it.DevAddress(e.t, p.operator), Nonce: p.nonce,
		IssuedAt: propT0, ExpiresAt: propT0 + p.lifetime, BasedOnBlock: p.based, Payload: p.payload,
	}, p.proposer, p.operator, 1)
}

func (e *propEnv) put(req byo.ProposalRequest, receivedAt uint64, lim store.ProposalLimits) error {
	return e.st.CommitProposal(store.ProposalRecord{Request: req, ReceivedAt: int64(receivedAt)}, lim)
}

func (e *propEnv) mustPut(req byo.ProposalRequest, receivedAt uint64) common.Hash {
	e.t.Helper()
	if err := e.put(req, receivedAt, roomy); err != nil {
		e.t.Fatalf("CommitProposal: %v", err)
	}
	return idOf(e.t, req)
}

func idOf(t *testing.T, req byo.ProposalRequest) common.Hash {
	t.Helper()
	p, err := req.Proposal.Parse()
	if err != nil {
		t.Fatal(err)
	}
	return p.Digest(req.ChainID)
}

func (e *propEnv) wantStatus(id common.Hash, now uint64, want string) {
	e.t.Helper()
	got, ok := e.st.ProposalStatus(id, now)
	if !ok || got != want {
		e.t.Fatalf("status %q (stored %v), want %q", got, ok, want)
	}
}

// view returns the stored view of id from status=all.
func (e *propEnv) view(id common.Hash, now uint64) store.ProposalView {
	e.t.Helper()
	page, _, err := e.st.Proposals(it.VectorVault, false, now, "", store.ProposalMaxLimit)
	if err != nil {
		e.t.Fatal(err)
	}
	for _, v := range page.Items {
		if v.ID == id {
			return v
		}
	}
	e.t.Fatalf("proposal %s not listed", id)
	return store.ProposalView{}
}

func spec() it.GrantSpec { return it.DefaultGrantSpec(propT0 + 10*86400) }

func TestProposalSupersede(t *testing.T) {
	e := newPropEnv(t)
	now := propT0 + 10
	grant1 := e.mustPut(e.sign(prop{operator: propOp, nonce: 1, payload: it.GrantPayload(t, spec())}), now)
	revoke := e.mustPut(e.sign(prop{operator: propOp, nonce: 2, payload: it.RevokePayload(t, 1), lifetime: 3600}), now)
	other := e.mustPut(e.sign(prop{operator: propOp2, nonce: 1, payload: it.GrantPayload(t, spec())}), now)
	grant3 := e.mustPut(e.sign(prop{operator: propOp, nonce: 3, payload: it.GrantPayload(t, spec())}), now)

	e.wantStatus(grant1, now, store.ProposalSuperseded)
	if v := e.view(grant1, now); v.SupersededBy == nil || *v.SupersededBy != grant3 {
		t.Fatalf("supersededBy %v, want %s", v.SupersededBy, grant3)
	}
	e.wantStatus(revoke, now, store.ProposalPending) // another kind
	e.wantStatus(other, now, store.ProposalPending)  // another operator
	e.wantStatus(grant3, now, store.ProposalPending)

	// An older proposal that expired before the newer one arrived stays expired.
	late := propT0 + 7200
	e.wantStatus(revoke, late, store.ProposalExpired)
	e.mustPut(e.sign(prop{operator: propOp, nonce: 4, payload: it.RevokePayload(t, 2)}), late)
	e.wantStatus(revoke, late, store.ProposalExpired)
	if v := e.view(revoke, late); v.SupersededBy != nil || v.Executed != nil {
		t.Fatalf("expired proposal has supersededBy %v executed %v", v.SupersededBy, v.Executed)
	}
}

func TestProposalNonceAndDuplicate(t *testing.T) {
	e := newPropEnv(t)
	now := propT0 + 10
	req := e.sign(prop{operator: propOp, nonce: 5, payload: it.GrantPayload(t, spec())})
	e.mustPut(req, now)
	if err := e.put(req, now+1, roomy); !errors.Is(err, store.ErrDuplicate) {
		t.Fatalf("resubmission: %v, want ErrDuplicate", err)
	}
	for _, n := range []uint64{5, 4} {
		err := e.put(e.sign(prop{operator: propOp, nonce: n, payload: it.RevokePayload(t, 1)}), now, roomy)
		if !errors.Is(err, store.ErrStaleNonce) {
			t.Fatalf("nonce %d: %v, want ErrStaleNonce", n, err)
		}
	}
	// Nonces are per operator.
	e.mustPut(e.sign(prop{operator: propOp2, nonce: 1, payload: it.RevokePayload(t, 3)}), now)
}

func TestProposalQuotas(t *testing.T) {
	e := newPropEnv(t)
	lim := store.ProposalLimits{OpenPerAgent: 2, OpenPerVault: 3, DailyPerAgent: 4}
	now := propT0 + 10
	put := func(operator int, nonce uint64, payload []byte, at uint64, lifetime uint64, want error) {
		t.Helper()
		err := e.put(e.sign(prop{operator: operator, nonce: nonce, payload: payload, lifetime: lifetime}), at, lim)
		if !errors.Is(err, want) {
			t.Fatalf("operator %d nonce %d: %v, want %v", operator, nonce, err, want)
		}
	}
	put(propOp, 1, it.GrantPayload(t, spec()), now, 0, nil)
	put(propOp, 2, it.RevokePayload(t, 1), now, 0, nil)
	// A third open kind is over the agent quota.
	put(propOp, 3, it.ChangePayload(t, []int64{1}, spec()), now, 0, store.ErrProposalQuota)
	// A proposal that supersedes one of the same kind keeps the open count.
	put(propOp, 3, it.GrantPayload(t, spec()), now, 0, nil)
	// The vault quota counts every operator.
	put(propOp2, 1, it.GrantPayload(t, spec()), now, 0, nil)
	put(propOp2, 2, it.RevokePayload(t, 3), now, 0, store.ErrProposalQuota)
	// The daily quota counts stored proposals, superseded ones included: 3 so far for propOp.
	put(propOp, 4, it.GrantPayload(t, spec()), now, 0, nil)
	put(propOp, 5, it.GrantPayload(t, spec()), now, 0, store.ErrProposalQuota)
	// A day later the daily quota has room again.
	day := now + 86400
	put(propOp, 5, it.GrantPayload(t, spec()), day, 0, nil)

	// An expired proposal no longer counts as open.
	f := newPropEnv(t)
	one := store.ProposalLimits{OpenPerAgent: 1, OpenPerVault: 20, DailyPerAgent: 30}
	if err := f.put(f.sign(prop{operator: propOp, nonce: 1, payload: it.GrantPayload(t, spec()), lifetime: 3600}), now, one); err != nil {
		t.Fatal(err)
	}
	if err := f.put(f.sign(prop{operator: propOp, nonce: 2, payload: it.RevokePayload(t, 1)}), now, one); !errors.Is(err, store.ErrProposalQuota) {
		t.Fatalf("second open proposal: %v, want ErrProposalQuota", err)
	}
	if err := f.put(f.sign(prop{operator: propOp, nonce: 2, payload: it.RevokePayload(t, 1)}), propT0+3601, one); err != nil {
		t.Fatalf("after the first expired: %v", err)
	}
}

func TestProposalExecutedRevoke(t *testing.T) {
	e := newPropEnv(t)
	now := propT0 + 10
	both := e.mustPut(e.sign(prop{operator: propOp, nonce: 1, payload: it.RevokePayload(t, 1, 2), based: 1}), now)
	e.commit(it.GrantRevoked(it.VectorVault, 1, e.next(0)))
	e.wantStatus(both, now, store.ProposalPending)
	e.commit(it.GrantRevoked(it.VectorVault, 2, e.next(0)))
	e.wantStatus(both, now, store.ProposalExecuted)
	want := store.ProposalExecution{TxHash: txOf(3), Block: 3, Time: itoa(blockTime(3))}
	if got := e.view(both, now).Executed; got == nil || *got != want {
		t.Fatalf("executed %+v, want %+v", got, want)
	}

	// A revocation at or before basedOnBlock is not an execution.
	f := newPropEnv(t)
	f.commit(it.GrantRevoked(it.VectorVault, 1, f.next(0)))
	stale := f.mustPut(f.sign(prop{operator: propOp, nonce: 1, payload: it.RevokePayload(t, 1), based: 2}), now)
	f.wantStatus(stale, now, store.ProposalPending)

	// Nor is one after expiresAt.
	g := newPropEnv(t)
	short := g.mustPut(g.sign(prop{operator: propOp, nonce: 1, payload: it.RevokePayload(t, 1), based: 1, lifetime: 1}), propT0)
	g.commit(it.GrantRevoked(it.VectorVault, 1, g.next(0)))
	g.wantStatus(short, propT0+10, store.ProposalExpired)
}

func TestProposalExecutedGrantMatching(t *testing.T) {
	base := spec()
	cases := []struct {
		name  string
		edit  func(*it.GrantSpec)
		other bool // created for another operator
		match bool
	}{
		{"as proposed", func(*it.GrantSpec) {}, false, true},
		{"tightened", func(g *it.GrantSpec) {
			g.MaxAmountPerTrade, g.TotalBudget, g.Expiry = 50, 100, g.Expiry-3600
			g.MaxExecutionsPerWindow, g.WindowSeconds = 1, 43200
		}, false, true},
		{"another operator", func(*it.GrantSpec) {}, true, false},
		{"larger budget", func(g *it.GrantSpec) { g.TotalBudget++ }, false, false},
		{"larger cap", func(g *it.GrantSpec) { g.MaxAmountPerTrade++ }, false, false},
		{"later expiry", func(g *it.GrantSpec) { g.Expiry++ }, false, false},
		{"more executions", func(g *it.GrantSpec) { g.MaxExecutionsPerWindow++ }, false, false},
		{"shorter window", func(g *it.GrantSpec) { g.WindowSeconds-- }, false, false},
		{"another adapter", func(g *it.GrantSpec) { g.Adapter = common.HexToAddress("0xada0") }, false, false},
		{"swapped tokens", func(g *it.GrantSpec) { g.TokenIn, g.TokenOut = g.TokenOut, g.TokenIn }, false, false},
		{"extra route", func(g *it.GrantSpec) {
			g.RouteHashes = append(g.RouteHashes, crypto.Keccak256Hash([]byte("other")))
		}, false, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := newPropEnv(t)
			now := propT0 + 10
			id := e.mustPut(e.sign(prop{operator: propOp, nonce: 1, payload: it.GrantPayload(t, base), based: 1}), now)
			g := base
			c.edit(&g)
			operator := it.DevAddress(t, propOp)
			if c.other {
				operator = it.DevAddress(t, propOp2)
			}
			e.commit(it.GrantCreatedSpec(t, it.VectorVault, 9, operator, g, e.next(0))...)
			want := store.ProposalPending
			if c.match {
				want = store.ProposalExecuted
			}
			e.wantStatus(id, now, want)
		})
	}

	// A grant already created at basedOnBlock does not execute a later proposal; one indexed before the proposal
	// arrived but after basedOnBlock does, at once.
	e := newPropEnv(t)
	e.commit(it.GrantCreatedSpec(t, it.VectorVault, 9, it.DevAddress(t, propOp), base, e.next(0))...)
	old := e.mustPut(e.sign(prop{operator: propOp, nonce: 1, payload: it.GrantPayload(t, base), based: 2}), propT0+10)
	e.wantStatus(old, propT0+10, store.ProposalPending)
	fresh := e.mustPut(e.sign(prop{operator: propOp, nonce: 2, payload: it.GrantPayload(t, base), based: 1}), propT0+10)
	e.wantStatus(fresh, propT0+10, store.ProposalExecuted)
}

func TestProposalExecutedChange(t *testing.T) {
	e := newPropEnv(t)
	now := propT0 + 10
	newGrant := spec()
	newGrant.TotalBudget = 200
	change := e.mustPut(e.sign(prop{operator: propOp, proposer: 2, nonce: 1,
		payload: it.ChangePayload(t, []int64{1}, newGrant), based: 1}), now)
	// A pending permit.grant with the same parameters does not take the change's grant.
	grant := e.mustPut(e.sign(prop{operator: propOp, nonce: 2, payload: it.GrantPayload(t, newGrant), based: 1}), now)
	// The new grant alone does not execute the change.
	e.commit(it.GrantCreatedSpec(t, it.VectorVault, 4, it.DevAddress(t, propOp), newGrant, e.next(0))...)
	e.wantStatus(change, now, store.ProposalPending)
	e.wantStatus(grant, now, store.ProposalExecuted) // nothing else claimed grant 4
	// A second multicall: revoke grant 1 and create grant 5.
	logs := []store.RawLog{it.GrantRevoked(it.VectorVault, 1, e.next(0))}
	logs = append(logs, it.GrantCreatedSpec(t, it.VectorVault, 5, it.DevAddress(t, propOp), newGrant, e.next(1))...)
	e.commit(logs...)
	e.wantStatus(change, now, store.ProposalExecuted)
	if got := e.view(change, now).Executed; got == nil || got.TxHash != txOf(3) {
		t.Fatalf("executed %+v, want tx of block 3", got)
	}
	if v := e.view(change, now); v.ProposerRole != "reporter" || !reflect.DeepEqual(v.GrantIDs, []string{"1"}) {
		t.Fatalf("view role %q grants %v", v.ProposerRole, v.GrantIDs)
	}

	// With both pending, one multicall(revoke, grant) executes the change, not the earlier permit.grant.
	f := newPropEnv(t)
	g := f.mustPut(f.sign(prop{operator: propOp, nonce: 1, payload: it.GrantPayload(t, newGrant), based: 1}), now)
	c := f.mustPut(f.sign(prop{operator: propOp, nonce: 2, payload: it.ChangePayload(t, []int64{2}, newGrant), based: 1}), now)
	logs = []store.RawLog{it.GrantRevoked(it.VectorVault, 2, f.next(0))}
	logs = append(logs, it.GrantCreatedSpec(t, it.VectorVault, 4, it.DevAddress(t, propOp), newGrant, f.next(1))...)
	f.commit(logs...)
	f.wantStatus(c, now, store.ProposalExecuted)
	f.wantStatus(g, now, store.ProposalPending)
}

// TestProposalReplay: statuses are derived from the log, so a restart serves the same pages.
func TestProposalReplay(t *testing.T) {
	e := newPropEnv(t)
	now := propT0 + 10
	e.mustPut(e.sign(prop{operator: propOp, nonce: 1, payload: it.GrantPayload(t, spec()), based: 1}), now)
	e.mustPut(e.sign(prop{operator: propOp, nonce: 2, payload: it.RevokePayload(t, 2), based: 1}), now)
	e.mustPut(e.sign(prop{operator: propOp, proposer: 2, nonce: 3, payload: it.GrantPayload(t, spec()), based: 1}), now)
	e.commit(it.GrantRevoked(it.VectorVault, 2, e.next(0)))
	e.mustPut(e.sign(prop{operator: propOp2, nonce: 1, payload: it.RevokePayload(t, 3), lifetime: 60}), now)
	before, _, err := e.st.Proposals(it.VectorVault, false, now+120, "", 50)
	if err != nil {
		t.Fatal(err)
	}
	e.reopen()
	after, _, err := e.st.Proposals(it.VectorVault, false, now+120, "", 50)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("replay differs:\n%+v\n%+v", before, after)
	}
	statuses := map[string]int{}
	for _, v := range after.Items {
		statuses[v.Status]++
	}
	if !reflect.DeepEqual(statuses, map[string]int{"superseded": 1, "executed": 1, "pending": 1, "expired": 1}) {
		t.Fatalf("statuses %v", statuses)
	}
}

func TestProposalPages(t *testing.T) {
	e := newPropEnv(t)
	now := propT0 + 10
	var ids []common.Hash
	for n := uint64(1); n <= 5; n++ {
		ids = append(ids, e.mustPut(e.sign(prop{operator: propOp, nonce: n, payload: it.GrantPayload(t, spec())}), now))
	}
	var got []common.Hash
	cursor := ""
	for {
		page, found, err := e.st.Proposals(it.VectorVault, false, now, cursor, 2)
		if !found || err != nil {
			t.Fatal(found, err)
		}
		for _, v := range page.Items {
			got = append(got, v.ID)
		}
		if page.NextCursor == nil {
			break
		}
		cursor = *page.NextCursor
	}
	want := []common.Hash{ids[4], ids[3], ids[2], ids[1], ids[0]}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("pages %v, want newest first %v", got, want)
	}
	pending, _, _ := e.st.Proposals(it.VectorVault, true, now, "", 50)
	if len(pending.Items) != 1 || pending.Items[0].ID != ids[4] || pending.Status != "pending" {
		t.Fatalf("pending page %+v", pending)
	}
	for _, bad := range []string{"5", "-1", "01", "x"} {
		if _, _, err := e.st.Proposals(it.VectorVault, false, now, bad, 2); err == nil {
			t.Errorf("cursor %q accepted", bad)
		}
	}
	if _, found, _ := e.st.Proposals(common.HexToAddress("0x1234"), false, now, "", 2); found {
		t.Error("unknown vault found")
	}
}

func itoa(n uint64) string { return strconv.FormatUint(n, 10) }

// TestProposalSupersededThenExecuted: an execution of an older proposal that is indexed only after a newer one
// superseded it still marks it executed (executed beats superseded). When both fit the grant, the newer one takes it.
func TestProposalSupersededThenExecuted(t *testing.T) {
	e := newPropEnv(t)
	now := propT0 + 10
	older := spec()
	newer := spec()
	newer.TotalBudget = 200
	first := e.mustPut(e.sign(prop{operator: propOp, nonce: 1, payload: it.GrantPayload(t, older), based: 1}), now)
	second := e.mustPut(e.sign(prop{operator: propOp, nonce: 2, payload: it.GrantPayload(t, newer), based: 1}), now)
	e.wantStatus(first, now, store.ProposalSuperseded)
	// The owner signed the first proposal's link; its grant is indexed after the second proposal arrived.
	e.commit(it.GrantCreatedSpec(t, it.VectorVault, 4, it.DevAddress(t, propOp), older, e.next(0))...)
	e.wantStatus(first, now, store.ProposalExecuted)
	e.wantStatus(second, now, store.ProposalPending)
	if v := e.view(first, now); v.SupersededBy != nil || v.Executed == nil || v.Executed.TxHash != txOf(2) {
		t.Fatalf("view %+v", v)
	}
	// The replay agrees.
	e.reopen()
	e.wantStatus(first, now, store.ProposalExecuted)
	e.wantStatus(second, now, store.ProposalPending)

	// Both proposals fit a grant at the newer one's limits: the newer one takes it, the older stays superseded.
	f := newPropEnv(t)
	a := f.mustPut(f.sign(prop{operator: propOp, nonce: 1, payload: it.GrantPayload(t, older), based: 1}), now)
	b := f.mustPut(f.sign(prop{operator: propOp, nonce: 2, payload: it.GrantPayload(t, newer), based: 1}), now)
	f.commit(it.GrantCreatedSpec(t, it.VectorVault, 4, it.DevAddress(t, propOp), newer, f.next(0))...)
	f.wantStatus(b, now, store.ProposalExecuted)
	f.wantStatus(a, now, store.ProposalSuperseded)
}

// TestProposalNonceLead: a nonce more than MaxNonceLead above the receive time is refused, so no proposal can push
// the operator's nonce out of reach.
func TestProposalNonceLead(t *testing.T) {
	e := newPropEnv(t)
	now := propT0 + 10
	for _, n := range []uint64{^uint64(0), now + store.MaxNonceLead + 1} {
		err := e.put(e.sign(prop{operator: propOp, nonce: n, payload: it.RevokePayload(t, 1)}), now, roomy)
		if !errors.Is(err, store.ErrNonceTooHigh) {
			t.Fatalf("nonce %d: %v, want ErrNonceTooHigh", n, err)
		}
	}
	// frogfarm-agent's nonce is max(last+1, unix time): accepted, and so is the bound itself.
	e.mustPut(e.sign(prop{operator: propOp, nonce: now, payload: it.RevokePayload(t, 1)}), now)
	e.mustPut(e.sign(prop{operator: propOp, nonce: now + store.MaxNonceLead, payload: it.GrantPayload(t, spec())}), now)
}
