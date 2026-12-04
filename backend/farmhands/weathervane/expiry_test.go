package weathervane

import (
	"math/big"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
)

func TestFinalDayExit(t *testing.T) {
	set := settings(map[string]string{"schemaVersion": `"3"`, "exitBeforeExpiry": "true"})
	expiry := now.Add(expiryWindow)
	market := func(at time.Time, balance int64) *sdktest.Builder {
		return mkt(at, stayOn).AssetBalance(big.NewInt(balance)).Edit(func(s *sdk.Snapshot) {
			s.Asset.Sell.Expiry = expiry
			// The buy grant lasts longer, so a zero holding must not trigger another buy.
			s.Asset.Buy.Expiry = expiry.Add(7 * day)
		})
	}
	for _, set := range []string{
		settings(nil),
		settings(map[string]string{"schemaVersion": `"3"`}),
	} {
		wantTrade(t, eval(t, set, market(now, 0)), sdk.ActionBuy, sdktest.USDC(20), CodeTrendBuy, "")
	}
	wantTrade(t, eval(t, set, market(now.Add(-time.Second), 0)), sdk.ActionBuy, sdktest.USDC(20), CodeTrendBuy, "")

	// The window is inclusive at its start. Keep selling in capped steps until the refreshed balance is zero.
	b := market(now, 100_000)
	o := eval(t, set, b)
	wantTrade(t, o, sdk.ActionSell, big.NewInt(capSats), CodeExpiryExit, "")
	if o.Settings != SettingsSchema || o.State != sdk.StateSelling || len(o.Watch) != 0 {
		t.Fatalf("final-day outcome %+v", o)
	}
	field, ok := o.Reasons[0].Field("at")
	if !ok || field.Int != expiry.Unix() {
		t.Fatalf("decision reason lacks grant expiry: %+v", o.Reasons[0])
	}
	wantTrade(t, eval(t, set, b), sdk.ActionSell, big.NewInt(capSats), CodeExpiryExit, "")

	fill := sdk.Trade{Asset: sdktest.AssetSymbol, Time: now, Side: sdk.ActionSell, Amount: big.NewInt(capSats), Filled: true}
	next := market(now.Add(5*time.Minute), 60_000).Edit(func(s *sdk.Snapshot) { s.Book.Trades = []sdk.Trade{fill} })
	wantHold(t, eval(t, set, next), CodeSpacing, "")
	next = market(now.Add(time.Hour), 60_000).Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = []sdk.Trade{fill}
		s.Asset.Sell.Remaining = big.NewInt(30_000)
	})
	wantTrade(t, eval(t, set, next), sdk.ActionSell, big.NewInt(30_000), CodeExpiryExit, "")
	wantTrade(t, eval(t, set, market(expiry.Add(-expirySubmitMargin-time.Second), 20_000)), sdk.ActionSell, big.NewInt(20_000), CodeExpiryExit, "")
	wantHold(t, eval(t, set, market(expiry.Add(-expirySubmitMargin), 20_000)), CodeExpiryCutoff, "")
	wantHold(t, eval(t, set, market(expiry.Add(-time.Second), 20_000)), CodeExpiryCutoff, "")
	wantHold(t, eval(t, set, market(now.Add(2*time.Hour), 0)), CodeExpiryCash, "")
	flat := eval(t, set, market(expiry, 0))
	wantHold(t, flat, CodeExpiryCash, "")
	if field, found := flat.Hold.Field("at"); !found || field.Int != expiry.Unix() {
		t.Fatalf("flat hold lacks the expired permit's timestamp: %+v", flat.Hold)
	}
	wantHold(t, eval(t, set, market(expiry.Add(time.Second), 20_000)), CodeExpiryNoSell, "")
	wantHold(t, eval(t, set, market(expiry.Add(time.Second), 0).Edit(func(s *sdk.Snapshot) { s.Asset.Sell = nil })), CodeExpiryCashNoDate, "")
}

func TestFinalDayExitSafeguards(t *testing.T) {
	set := settings(map[string]string{"schemaVersion": `"3"`, "exitBeforeExpiry": "true"})
	for _, tc := range []struct {
		name string
		edit func(*sdk.Snapshot)
		code sdk.Code
	}{
		{"revoked", func(s *sdk.Snapshot) { s.Asset.Sell.Revoked = true }, CodeExpiryNoSell},
		{"adapter disabled", func(s *sdk.Snapshot) { s.Asset.Sell.AdapterEnabled = false }, CodeExpiryNoSell},
		{"rate window", func(s *sdk.Snapshot) { s.Asset.Sell.Window.Remaining = 0 }, sdk.CodeWindow},
		{"budget spent", func(s *sdk.Snapshot) { s.Asset.Sell.Remaining.SetInt64(0) }, sdk.CodeBudgetSpent},
		{"stale oracle", func(s *sdk.Snapshot) { s.Stable.Oracle.Usable = false }, sdk.CodePriceStale},
		{"unchecked oracle", func(s *sdk.Snapshot) { s.Asset.Token.OracleCheckDisabled = true }, sdk.CodeOracleUnchecked},
		{"park hold", func(s *sdk.Snapshot) { s.Book.Parked = &sdk.Park{At: now.Add(-day), Code: CodeParked} }, CodeParkedHolding},
		{"unreadable book", func(s *sdk.Snapshot) { s.Book.Readable = false }, CodeBookUnread},
		{"unsettled sell", func(s *sdk.Snapshot) {
			s.Book.Trades = []sdk.Trade{{Asset: sdktest.AssetSymbol, Time: now.Add(-2 * time.Hour), Side: sdk.ActionSell, Pending: true}}
		}, CodeExpiryPending},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := mkt(now, stayOn).AssetBalance(big.NewInt(100_000)).Edit(func(s *sdk.Snapshot) {
				s.Asset.Sell.Expiry = now.Add(time.Hour)
				tc.edit(s)
			})
			wantHold(t, eval(t, set, b), tc.code, "")
		})
	}
}

func TestFinalDayExitClosedSellPreventsReentryBeforeWindow(t *testing.T) {
	set := settings(map[string]string{"schemaVersion": `"3"`, "exitBeforeExpiry": "true"})
	for _, reason := range []string{"revoked", "adapter disabled", "missing"} {
		t.Run(reason, func(t *testing.T) {
			b := mkt(now, stayOn).AssetBalance(big.NewInt(20_000)).Edit(func(s *sdk.Snapshot) {
				s.Asset.Sell.Expiry = now.Add(2 * day)
				switch reason {
				case "revoked":
					s.Asset.Sell.Revoked = true
				case "adapter disabled":
					s.Asset.Sell.AdapterEnabled = false
				case "missing":
					s.Asset.Sell = nil
					s.Book.Trades = []sdk.Trade{{Asset: sdktest.AssetSymbol, Side: sdk.ActionSell, Pending: true}}
				}
			})
			wantHold(t, eval(t, set, b), CodeExpiryNoSell, "")
		})
	}
}
