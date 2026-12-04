package costbasis

import "github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"

// BookFills returns the fills in a Farmhand's book for one asset symbol, oldest first: live trades whose amounts are
// a confirmed receipt's Executed event, and the simulated trades a dry run's book carries. Pending, reverted, and
// unconfirmed trades are not fills.
func BookFills(trades []sdk.Trade, asset string) []Fill {
	var out []Fill
	for _, t := range trades {
		if t.Asset != asset || t.Amount == nil || t.Out == nil || !(t.Filled || t.DryRun) {
			continue
		}
		side := Buy
		switch t.Side {
		case sdk.ActionBuy:
		case sdk.ActionSell:
			side = Sell
		default:
			continue
		}
		out = append(out, Fill{Side: side, Paid: t.Amount, Got: t.Out, TxHash: t.TxHash, Block: t.Block, At: t.Time})
	}
	return out
}
