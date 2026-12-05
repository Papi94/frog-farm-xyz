package drip

import (
	"context"
	"io"
	"log/slog"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
)

// A second store, or a second service, on a state directory another one holds is refused: two drips sharing a hot
// wallet would collide on nonces and could pay twice. Closing the first releases the lock.
func TestStoreLockRefusesSecondStore(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)
	first, err := OpenStore(dir, now)
	if err != nil {
		t.Fatal(err)
	}
	if second, err := OpenStore(dir, now); err == nil {
		second.Close()
		t.Fatal("second store on a locked directory opened")
	} else if !strings.Contains(err.Error(), "locked by another drip") {
		t.Fatalf("unexpected error: %v", err)
	}
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	again, err := OpenStore(dir, now)
	if err != nil {
		t.Fatalf("after close: %v", err)
	}
	again.Close()

	// A running service holds its directory too.
	h := newHarness(t, nil)
	set, err := h.cfg.Settings()
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	if svc, err := New(context.Background(), set, h.chain, exec.NewKeySigner(h.key, big.NewInt(296)), h.ver, log, h.clk.now); err == nil {
		svc.Close()
		t.Fatal("second service on a held state directory started")
	}
}

// CF-Connecting-IP is trusted only on a loopback listener: any host on the same LAN or tailnet could reach a private or
// tailnet listener directly and forge the header.
func TestTrustCloudflareIPNeedsLoopbackListen(t *testing.T) {
	for _, listen := range []string{"127.0.0.1:8790", "127.0.0.2:8790", "[::1]:8790", "localhost:8790", "[::ffff:127.0.0.1]:8790"} {
		c := baseConfig(t.TempDir())
		c.Listen = listen
		if _, err := c.Settings(); err != nil {
			t.Errorf("%s: %v", listen, err)
		}
	}
	for _, listen := range []string{
		"10.0.0.5:8790", "172.16.0.1:8790", "192.168.1.2:8790", "100.100.1.1:8790", "100.64.0.1:8790", "[fd00::1]:8790",
		"0.0.0.0:8790", ":8790", "[::]:8790", "203.0.113.5:8790", "drip.example.com:8790", "127.0.0.1",
	} {
		c := baseConfig(t.TempDir())
		c.Listen = listen
		if _, err := c.Settings(); err == nil || !strings.Contains(err.Error(), "trustCloudflareIP") {
			t.Errorf("%s: want trustCloudflareIP refusal, got %v", listen, err)
		}
	}
	// Without the header trust, any listener is allowed.
	c := baseConfig(t.TempDir())
	c.Listen, c.TrustCloudflareIP = "0.0.0.0:8790", false
	if _, err := c.Settings(); err != nil {
		t.Fatal(err)
	}
}

// The status endpoint is throttled per client before any chain read, and an address's code check is cached.
func TestStatusThrottle(t *testing.T) {
	h := newHarness(t, nil)
	h.tune = func(s *Settings) {
		s.StatusPerIP, s.StatusGlobal = RateLimit{PerMinute: 30, Burst: 3}, RateLimit{PerMinute: 600, Burst: 5}
	}
	h.restart()
	to := freshAddr(t)
	get := func(ip string) resp {
		return h.do("GET", PathStatus+"?address="+to.Hex(), "", map[string]string{"CF-Connecting-IP": ip})
	}
	for i := 0; i < 3; i++ {
		if r := get("203.0.113.7"); r.code != 200 || r.body["eligible"] != true {
			t.Fatalf("status %d: %d %s", i, r.code, r.raw)
		}
	}
	h.chain.mu.Lock()
	codeReads := h.chain.codeReads
	h.chain.mu.Unlock()
	if codeReads != 1 {
		t.Fatalf("CodeAt read %d times for one address, want 1 (cached)", codeReads)
	}
	r := get("203.0.113.7")
	wantErr(t, r, 429, "rate-limited")
	if r.hdr.Get("Retry-After") != "2" {
		t.Fatalf("Retry-After %q", r.hdr.Get("Retry-After"))
	}
	// Another client has its own bucket, until the global one runs dry.
	if r := get("203.0.113.8"); r.code != 200 {
		t.Fatalf("other client: %d %s", r.code, r.raw)
	}
	if r := get("203.0.113.9"); r.code != 200 {
		t.Fatalf("third client: %d %s", r.code, r.raw)
	}
	wantErr(t, get("203.0.113.10"), 429, "rate-limited")
	// Tokens come back with time.
	h.clk.add(2 * time.Second)
	if r := get("203.0.113.7"); r.code != 200 {
		t.Fatalf("after refill: %d %s", r.code, r.raw)
	}
}

// POST /v1/drip is throttled per client before Turnstile is called.
func TestDripThrottleBeforeTurnstile(t *testing.T) {
	h := newHarness(t, nil)
	h.tune = func(s *Settings) { s.DripPerIP = RateLimit{PerMinute: 6, Burst: 2} }
	h.restart()
	to := freshAddr(t)
	wantErr(t, h.drip(to.Hex(), "bad-token", "203.0.113.7"), 403, "turnstile-failed")
	wantErr(t, h.drip(to.Hex(), "bad-token", "203.0.113.7"), 403, "turnstile-failed")
	calls := h.ver.calls
	wantErr(t, h.drip(to.Hex(), "good", "203.0.113.7"), 429, "rate-limited")
	if h.ver.calls != calls {
		t.Fatal("Turnstile called for a throttled request")
	}
	if n := h.chain.sentCount(); n != 0 {
		t.Fatalf("sent %d", n)
	}
	h.clk.add(10 * time.Second)
	if r := h.drip(to.Hex(), "good", "203.0.113.7"); r.code != 200 {
		t.Fatalf("after refill: %d %s", r.code, r.raw)
	}
}

// A pause that lands while the worker is reading gas prices for a transfer stops that signature: nothing is signed
// or broadcast, the drip stays pending, and it finishes once unpaused.
func TestPauseDuringPricingBlocksSignature(t *testing.T) {
	pause := filepath.Join(t.TempDir(), "pause")
	h := newHarness(t, func(c *Config) { c.PauseFile = pause; c.RespondWithinSeconds = 1 })
	// Price read 1 is admission; read 2 is the first transfer's signature.
	h.chain.set(func() {
		h.chain.onPrice = func(n int) {
			if n == 2 {
				_ = os.WriteFile(pause, nil, 0o600)
			}
		}
	})
	to := freshAddr(t)
	if r := h.drip(to.Hex(), "good", "203.0.113.7"); r.code != 202 {
		t.Fatalf("pending: %d %s", r.code, r.raw)
	}
	time.Sleep(100 * time.Millisecond)
	if n := h.chain.sentCount(); n != 0 {
		t.Fatalf("broadcast %d while paused", n)
	}
	d := h.status(to)["lastDrip"].(map[string]any)
	if d["status"] != StatusPending || d["transfers"].([]any)[0].(map[string]any)["status"] != LegPlanned {
		t.Fatalf("while paused: %v", d)
	}
	os.Remove(pause)
	waitFor(t, func() bool { return h.lastStatus(to) == StatusConfirmed })
	if n := h.chain.sentCount(); n != 3 {
		t.Fatalf("sent %d", n)
	}
}

// pauseOnSign creates the pause file the first time it signs: the pause lands between signing and recording.
type pauseOnSign struct {
	exec.Signer
	once  sync.Once
	pause string
}

func (p *pauseOnSign) SignTx(tx *types.Transaction) (*types.Transaction, error) {
	p.once.Do(func() { _ = os.WriteFile(p.pause, nil, 0o600) })
	return p.Signer.SignTx(tx)
}

// A pause that lands after the signature but before it is recorded discards the signature: nothing is recorded or
// broadcast.
func TestPauseBeforeBroadcastDiscardsSignature(t *testing.T) {
	pause := filepath.Join(t.TempDir(), "pause")
	ps := &pauseOnSign{pause: pause}
	h := newHarness(t, func(c *Config) { c.PauseFile = pause; c.RespondWithinSeconds = 1 })
	h.wrapSigner = func(s exec.Signer) exec.Signer { ps.Signer = s; return ps }
	h.restart()
	to := freshAddr(t)
	if r := h.drip(to.Hex(), "good", "203.0.113.7"); r.code != 202 {
		t.Fatalf("pending: %d %s", r.code, r.raw)
	}
	time.Sleep(100 * time.Millisecond)
	if n := h.chain.sentCount(); n != 0 {
		t.Fatalf("broadcast %d after a pause at signing", n)
	}
	d := h.status(to)["lastDrip"].(map[string]any)
	tr := d["transfers"].([]any)[0].(map[string]any)
	if d["status"] != StatusPending || tr["status"] != LegPlanned || tr["txHash"] != nil {
		t.Fatalf("while paused: %v", d)
	}
	os.Remove(pause)
	waitFor(t, func() bool { return h.lastStatus(to) == StatusConfirmed })
	if n := h.chain.sentCount(); n != 3 {
		t.Fatalf("sent %d", n)
	}
}

// When the hot wallet falls toward its floor after admission (a gas spike, an outside spend), the worker re-checks
// the floor with the transfer's actual cost and holds instead of signing below it.
func TestFloorRecheckHoldsSigning(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.RespondWithinSeconds = 1 })
	h.chain.set(func() {
		h.chain.onPrice = func(n int) {
			if n == 2 {
				h.chain.set(func() { h.chain.balances[h.hot] = new(big.Int).Mul(big.NewInt(60), hbar) })
			}
		}
	})
	to := freshAddr(t)
	if r := h.drip(to.Hex(), "good", "203.0.113.7"); r.code != 202 {
		t.Fatalf("pending: %d %s", r.code, r.raw)
	}
	time.Sleep(100 * time.Millisecond)
	if n := h.chain.sentCount(); n != 0 {
		t.Fatalf("signed %d below the floor", n)
	}
	if !strings.Contains(h.logs.String(), "reason=low-balance") {
		t.Fatalf("no hold logged: %s", h.logs.String())
	}
	h.chain.set(func() { h.chain.balances[h.hot] = new(big.Int).Mul(big.NewInt(1000), hbar) })
	waitFor(t, func() bool { return h.lastStatus(to) == StatusConfirmed })
}

func TestDripRequestDecoderIsStrict(t *testing.T) {
	h := newHarness(t, nil)
	a := freshAddr(t).Hex()
	for _, body := range []string{
		`{"address":"` + a + `","address":"` + a + `","turnstileToken":"good"}`,
		`{"address":"` + a + `","Address":"` + a + `","turnstileToken":"good"}`,
		`{"address":"` + a + `","turnstileToken":"good"}}`,
		`{"address":"` + a + `","turnstileToken":"good"}{}`,
		`[{"address":"` + a + `","turnstileToken":"good"}]`,
	} {
		wantErr(t, h.do("POST", PathDrip, body, map[string]string{"CF-Connecting-IP": "203.0.113.7"}), 400, "bad-request")
	}
	wantErr(t, h.do("POST", PathDrip, `{"address":"`+a+`","turnstileToken":"good"}`,
		map[string]string{"Content-Type": "application/jsonx", "CF-Connecting-IP": "203.0.113.7"}), 415, "bad-request")
	if n := h.chain.sentCount(); n != 0 {
		t.Fatalf("sent %d", n)
	}
	r := h.do("POST", PathDrip, `{"address":"`+a+`","turnstileToken":"good"}`,
		map[string]string{"Content-Type": "application/json; charset=utf-8", "CF-Connecting-IP": "203.0.113.7"})
	if r.code != 200 {
		t.Fatalf("well-formed: %d %s", r.code, r.raw)
	}
}

// firstLeg returns a copy of a drip's first transfer, read from the service's store.
func (h *harness) firstLeg(to common.Address) (Leg, bool) {
	h.svc.mu.Lock()
	defer h.svc.mu.Unlock()
	var out *Leg
	for _, rec := range h.svc.store.All() {
		if rec.Address == to {
			out = rec.Legs[0]
		}
	}
	if out == nil {
		return Leg{}, false
	}
	return *out, true
}

// parkFirstBroadcast pauses the drip from inside the window between recording a signed transfer and broadcasting it,
// the first time the worker reaches that window. recorded is closed once the pause is in place.
func parkFirstBroadcast(h *harness, pause string) (recorded chan struct{}) {
	recorded = make(chan struct{})
	var once sync.Once
	h.prepare = func(s *Service) {
		s.afterRecord = func() {
			once.Do(func() {
				if err := os.WriteFile(pause, nil, 0o600); err != nil {
					panic(err)
				}
				close(recorded)
			})
		}
	}
	return recorded
}

// A pause that lands after a signed transfer is recorded but before SendTransaction parks it: nothing is sent while
// paused, across a restart too, and once unpaused the same signed bytes are sent at the same nonce. The transfer is
// never taken as dropped, never signed again, and pays once.
func TestPauseAfterRecordParksBroadcast(t *testing.T) {
	pause := filepath.Join(t.TempDir(), "pause")
	h := newHarness(t, func(c *Config) { c.PauseFile = pause; c.RespondWithinSeconds = 1 })
	recorded := parkFirstBroadcast(h, pause)
	h.restart()
	to := freshAddr(t)
	if r := h.drip(to.Hex(), "good", "203.0.113.7"); r.code != 202 {
		t.Fatalf("pending: %d %s", r.code, r.raw)
	}
	select {
	case <-recorded:
	case <-time.After(5 * time.Second):
		t.Fatal("the worker never recorded a signed transfer")
	}
	waitFor(t, func() bool { return strings.Contains(h.logs.String(), "reason=paused") || h.chain.sentCount() > 0 })
	if n := h.chain.sentCount(); n != 0 {
		t.Fatalf("SendTransaction called %d times while paused", n)
	}
	parked, _ := h.firstLeg(to)
	if parked.Status != LegSent || parked.TxHash == "" || parked.RawTx == "" || parked.Nonce == nil || *parked.Nonce != 0 ||
		!parked.BroadcastAt.IsZero() || parked.Attempts != 1 || len(parked.Dropped) != 0 {
		t.Fatalf("parked transfer: %+v", parked)
	}
	if st := h.lastStatus(to); st != StatusPending {
		t.Fatalf("drip %s while parked", st)
	}
	// A restart while paused (or a crash inside the window) keeps it parked: the startup resume does not send it.
	h.restart()
	waitFor(t, func() bool {
		return strings.Contains(h.logs.String(), "recorded transfer not broadcast") || h.chain.sentCount() > 0
	})
	if n := h.chain.sentCount(); n != 0 {
		t.Fatalf("SendTransaction called %d times after a restart while paused", n)
	}
	if again, _ := h.firstLeg(to); again.Status != LegSent || again.TxHash != parked.TxHash || !again.BroadcastAt.IsZero() {
		t.Fatalf("after restart: %+v", again)
	}

	os.Remove(pause)
	waitFor(t, func() bool { return h.lastStatus(to) == StatusConfirmed })
	h.chain.mu.Lock()
	sent := append([]*types.Transaction(nil), h.chain.sent...)
	h.chain.mu.Unlock()
	if len(sent) != 3 {
		t.Fatalf("sent %d, want 3", len(sent))
	}
	if sent[0].Hash().Hex() != parked.TxHash || sent[0].Nonce() != 0 {
		t.Fatalf("first broadcast %s nonce %d, want the parked %s at nonce 0", sent[0].Hash().Hex(), sent[0].Nonce(), parked.TxHash)
	}
	if raw, _ := sent[0].MarshalBinary(); hexutilEncode(raw) != parked.RawTx {
		t.Fatal("broadcast bytes differ from the recorded bytes")
	}
	done, _ := h.firstLeg(to)
	if done.Status != LegConfirmed || done.TxHash != parked.TxHash || done.Attempts != 1 || len(done.Dropped) != 0 || done.BroadcastAt.IsZero() {
		t.Fatalf("finished transfer: %+v", done)
	}
	h.chain.mu.Lock()
	bal := h.chain.balances[to]
	h.chain.mu.Unlock()
	if bal == nil || bal.Cmp(new(big.Int).Mul(big.NewInt(20), hbar)) != 0 {
		t.Fatalf("recipient paid %v, want exactly 20 HBAR", bal)
	}
}

// While a transfer is parked it owns its nonce, which the node cannot see. A newer drip handled before the parked one
// is resumed holds instead of signing at that nonce; then the oldest drip goes first and both pay once, in nonce order.
func TestParkedNonceHoldsFreshSignature(t *testing.T) {
	pause := filepath.Join(t.TempDir(), "pause")
	h := newHarness(t, func(c *Config) { c.PauseFile = pause; c.RespondWithinSeconds = 1 })
	recorded := parkFirstBroadcast(h, pause)
	h.tune = func(s *Settings) { s.ResumeEvery = time.Hour } // only the queue and the startup resume run drips
	h.restart()
	a, b := freshAddr(t), freshAddr(t)
	if r := h.drip(a.Hex(), "good", "203.0.113.7"); r.code != 202 {
		t.Fatalf("a pending: %d %s", r.code, r.raw)
	}
	<-recorded
	parked, _ := h.firstLeg(a)
	os.Remove(pause)
	if r := h.drip(b.Hex(), "good", "203.0.113.8"); r.code != 202 {
		t.Fatalf("b pending: %d %s", r.code, r.raw)
	}
	waitFor(t, func() bool { return strings.Contains(h.logs.String(), "reason=nonce-reserved") })
	if n := h.chain.sentCount(); n != 0 {
		t.Fatalf("sent %d while a's nonce was parked", n)
	}
	if l, _ := h.firstLeg(b); l.Status != LegPlanned || l.TxHash != "" {
		t.Fatalf("b signed while a's nonce was parked: %+v", l)
	}
	h.restart()
	waitFor(t, func() bool { return h.lastStatus(a) == StatusConfirmed && h.lastStatus(b) == StatusConfirmed })
	h.chain.mu.Lock()
	sent := append([]*types.Transaction(nil), h.chain.sent...)
	h.chain.mu.Unlock()
	if len(sent) != 6 || sent[0].Hash().Hex() != parked.TxHash {
		t.Fatalf("sent %d, first %s, want 6 starting with the parked %s", len(sent), sent[0].Hash().Hex(), parked.TxHash)
	}
	for i, tx := range sent {
		if tx.Nonce() != uint64(i) {
			t.Fatalf("tx %d has nonce %d", i, tx.Nonce())
		}
	}
}
