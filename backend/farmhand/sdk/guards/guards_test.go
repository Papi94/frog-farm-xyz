package guards

import (
	"context"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
)

var now = time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

func veto(c sdk.Check) sdk.Code {
	if c.Veto == nil {
		return ""
	}
	return c.Veto.Code
}

func TestGuards(t *testing.T) {
	ctx := context.Background()
	base := func() *sdktest.Builder { return sdktest.New(now, 1) }
	cd := Cooldown{Side: sdk.ActionBuy, Every: 6 * time.Hour, Code: "cooldown"}
	if c := veto(cd.Pre(ctx, base().Build())); c != "" {
		t.Fatalf("empty book: %s", c)
	}
	if c := veto(cd.Pre(ctx, base().Trade(5*time.Hour, sdk.ActionBuy, sdktest.USDC(1)).Build())); c != "cooldown" {
		t.Fatalf("5h ago: %q", c)
	}
	if c := veto(cd.Pre(ctx, base().Trade(6*time.Hour, sdk.ActionBuy, sdktest.USDC(1)).Build())); c != "" {
		t.Fatalf("6h ago: %q", c)
	}
	// A sell does not start a buy cooldown.
	if c := veto(cd.Pre(ctx, base().Trade(time.Hour, sdk.ActionSell, sdktest.USDC(1)).Build())); c != "" {
		t.Fatalf("sell: %q", c)
	}

	dl := DailyLimit{Side: sdk.ActionBuy, Max: 2, Code: "max-buys-today"}
	two := base().Trade(23*time.Hour, sdk.ActionBuy, sdktest.USDC(1)).Trade(time.Hour, sdk.ActionBuy, sdktest.USDC(1))
	if c := veto(dl.Pre(ctx, two.Build())); c != "max-buys-today" {
		t.Fatalf("two today: %q", c)
	}
	old := base().Trade(25*time.Hour, sdk.ActionBuy, sdktest.USDC(1)).Trade(time.Hour, sdk.ActionBuy, sdktest.USDC(1))
	if c := veto(dl.Pre(ctx, old.Build())); c != "" {
		t.Fatalf("one today: %q", c)
	}

	br := BookReadable{Code: "book-unreadable"}
	if c := veto(br.Pre(ctx, base().Edit(func(s *sdk.Snapshot) { s.Book.Readable = false }).Build())); c != "book-unreadable" {
		t.Fatalf("unreadable: %q", c)
	}
	for _, g := range []sdk.Guard{cd, dl, br} {
		if c := g.Post(ctx, base().Build(), sdk.Order{}); c.Veto != nil || c.CapIn != nil {
			t.Fatalf("%s post must pass", g.Name())
		}
	}
}
