package rangeorder

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

func newKeeper(e *env, dry bool) (*Keeper, *[][]byte) {
	var published [][]byte
	k := &Keeper{ChainID: 8453, Vaults: []KeeperVault{{Vault: e.c, StartBlock: 1}},
		Sender: e.c.sender(crypto.PubkeyToAddress(e.keeperKey.PublicKey), e.pools()), Key: e.keeperKey, DryRun: dry,
		Now: e.c.clock, Publish: func(b []byte) error { published = append(published, b); return nil }}
	return k, &published
}

func TestKeeperCollectsCrossedAndUnwindsAged(t *testing.T) {
	e := newEnv(t)
	e.start()
	buy, _ := e.place(SideBuy, usd6(50))
	sell, _ := e.place(SideSell, big.NewInt(2e16))
	k, published := newKeeper(e, false)

	// Nothing to do: both orders rest and are young. The pass still publishes a heartbeat.
	res, err := k.Pass(context.Background())
	if err != nil || res.Positions != 2 || res.Collected+res.Unwound != 0 || len(*published) != 1 {
		t.Fatalf("idle pass %+v %v %d", res, err, len(*published))
	}
	// The buy order crosses; the sell order ages past maxPositionAge.
	e.c.setPoolTick(poolV3, buy.TickLower-20)
	e.c.advance(86401*time.Second, 40000)
	res, err = k.Pass(context.Background())
	if err != nil || res.Collected != 1 || res.Unwound != 1 || res.Failed != 0 {
		t.Fatalf("pass %+v %v", res, err)
	}
	keeperAddr := crypto.PubkeyToAddress(e.keeperKey.PublicKey).Hex()
	for _, c := range e.c.calls {
		if strings.HasSuffix(c, keeperAddr) && !strings.HasPrefix(c, "closeCrossed:") && !strings.HasPrefix(c, "unwind:") {
			t.Fatalf("keeper made call %s", c)
		}
	}
	if !strings.Contains(strings.Join(e.c.calls, ","), "closeCrossed:"+keeperAddr) || !strings.Contains(strings.Join(e.c.calls, ","), "unwind:"+keeperAddr) {
		t.Fatalf("calls %v", e.c.calls)
	}
	h, err := VerifyHeartbeat((*published)[1], 8453, crypto.PubkeyToAddress(e.keeperKey.PublicKey))
	if err != nil || h.Positions != 2 || h.DryRun {
		t.Fatalf("heartbeat %+v %v", h, err)
	}
	// The runner then sees both closes on chain: the buy as filled by the keeper, the sell as a keeper unwind.
	e.beat()
	e.poll(nil)
	_ = sell
	var states []string
	for _, o := range e.m.Orders() {
		states = append(states, string(o.State)+"/"+o.ClosedBy)
	}
	if strings.Join(states, ",") != "unwound/keeper,unwound/keeper" {
		t.Fatalf("runner view %v", states)
	}
}

func TestKeeperDryRunAndOutage(t *testing.T) {
	e := newEnv(t)
	e.start()
	buy, _ := e.place(SideBuy, usd6(50))
	e.c.setPoolTick(poolV3, buy.TickLower-20)
	k, published := newKeeper(e, true)
	res, err := k.Pass(context.Background())
	if err != nil || res.Collected != 1 {
		t.Fatalf("%+v %v", res, err)
	}
	if strings.Contains(strings.Join(e.c.calls, ","), "closeCrossed") {
		t.Fatal("dry run sent a transaction")
	}
	h, _ := VerifyHeartbeat((*published)[0], 8453, k.Sender.From())
	if !h.DryRun {
		t.Fatal("dry-run heartbeat not marked")
	}
	// RPC down: no heartbeat, so runners hold new orders.
	e.c.down = true
	if _, err := k.Pass(context.Background()); err == nil || len(*published) != 1 {
		t.Fatalf("outage pass published: %v", err)
	}
	e.c.down = false
	// Low gas balance: no heartbeat either.
	k.DryRun = false
	k.Balance = func(context.Context) (*big.Int, error) { return big.NewInt(1), nil }
	k.MinBalanceWei = big.NewInt(1e15)
	if _, err := k.Pass(context.Background()); err == nil || len(*published) != 1 {
		t.Fatalf("low balance published: %v", err)
	}
}

func TestKeeperGuardRefusesOtherCalls(t *testing.T) {
	e := newEnv(t)
	g := keeperGuard{e.c.sender(stranger, e.pools())}
	for _, method := range []string{"closePosition", "collectFees", "openPosition", "reconcile"} {
		var data []byte
		switch method {
		case "closePosition":
			data, _ = e.c.ClosePositionCall(big.NewInt(1), big.NewInt(1))
		case "collectFees":
			data, _ = e.c.CollectFeesCall(big.NewInt(1))
		case "openPosition":
			data, _ = e.c.OpenPositionCall(big.NewInt(1), -10, 10, big.NewInt(1), big.NewInt(1))
		case "reconcile":
			data, _ = VaultABI.Pack("reconcile", big.NewInt(1))
		}
		if _, err := g.Send(context.Background(), e.c.vault, data, 0); !errors.Is(err, ErrSelectorNotAllowed) {
			t.Errorf("%s: %v", method, err)
		}
		if err := g.Simulate(context.Background(), e.c.vault, data); !errors.Is(err, ErrSelectorNotAllowed) {
			t.Errorf("%s simulate: %v", method, err)
		}
	}
	if len(e.c.calls) != 0 {
		t.Fatalf("calls %v", e.c.calls)
	}
	// The configuration check rejects an EthSender that could sign other calls.
	if err := CheckKeeperSender(&EthSender{}); err == nil {
		t.Error("unrestricted EthSender accepted")
	}
	wide := KeeperSelectors()
	wide[Selector("closePosition")] = true
	if err := CheckKeeperSender(&EthSender{Allowed: wide}); err == nil {
		t.Error("EthSender allowing closePosition accepted")
	}
	if err := CheckKeeperSender(&EthSender{Allowed: KeeperSelectors()}); err != nil {
		t.Error(err)
	}
}

func TestHeartbeatVerify(t *testing.T) {
	e := newEnv(t)
	addr := crypto.PubkeyToAddress(e.keeperKey.PublicKey)
	b, err := SignHeartbeat(Heartbeat{ChainID: 8453, Keeper: addr, IssuedAt: t0.Unix()}, e.keeperKey)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyHeartbeat(b, 8453, addr); err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyHeartbeat(b, 84532, addr); err == nil {
		t.Error("wrong chain accepted")
	}
	if _, err := VerifyHeartbeat(b, 8453, stranger); err == nil {
		t.Error("wrong keeper accepted")
	}
	tampered := []byte(strings.Replace(string(b), `\"positions\":0`, `\"positions\":9`, 1))
	if _, err := VerifyHeartbeat(tampered, 8453, addr); err == nil {
		t.Error("tampered payload accepted")
	}
	if _, err := SignHeartbeat(Heartbeat{ChainID: 8453, Keeper: stranger}, e.keeperKey); err == nil {
		t.Error("signed for another address")
	}
	src := &memHeartbeat{b: b}
	if age := KeeperAge(context.Background(), src, 8453, addr, t0.Add(45*time.Second)); age != 45*time.Second {
		t.Errorf("age %v", age)
	}
	if age := KeeperAge(context.Background(), src, 8453, addr, t0.Add(-2*time.Minute)); age != -1 {
		t.Errorf("future heartbeat age %v", age)
	}
	if age := KeeperAge(context.Background(), src, 8453, common.Address{}, t0); age != -1 {
		t.Errorf("no keeper configured: %v", age)
	}
	path := t.TempDir() + "/hb.json"
	if err := WriteFileAtomic(path, b); err != nil {
		t.Fatal(err)
	}
	if age := KeeperAge(context.Background(), FileHeartbeat{Path: path}, 8453, addr, t0); age != 0 {
		t.Errorf("file heartbeat age %v", age)
	}
}
