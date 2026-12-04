// Package money is the indexer's vault-level money math (PLAN D3): the external cashflows of a vault with the swap
// legs subtracted, the Chainlink price of a token at a time, and the money summary and value series built from
// them. It is pure and deterministic: the same chain facts and rounds always give the same numbers, with no clock,
// RPC, or map-order dependence. schemas/money/vectors.json holds the shared cases.
//
// A Farmhand's own cost basis is not computed here; it stays in backend/farmhand/costbasis.
//
// Conventions, from schemas/indexer:
//
//   - amounts are integers in raw token units, prices are USD with 8 decimals (E8), USD values have 6 (E6);
//   - USD E6 = raw × priceE8 / 10^(decimals + 2), rounded toward zero, per token and per flow, before summing;
//   - a token's price at time t is the newest round with a positive answer and updatedAt ≤ t. It is fresh when
//     t − updatedAt ≤ the token's maxStaleness, stale when older, and missing when there is no such round;
//   - JSON integers are decimal strings, addresses lowercase hex.
package money

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"strconv"
	"strings"

	"github.com/ethereum/go-ethereum/common"
)

// Price statuses, as in summary.v1 byToken.priceStatus.
const (
	StatusFresh   = "fresh"
	StatusStale   = "stale"
	StatusMissing = "missing"
)

// Cashflow kinds and sources.
const (
	KindDeposit  = "deposit"
	KindWithdraw = "withdraw"

	// SourceTransfer is an ERC-20 transfer into the vault that no swap or refund explains.
	SourceTransfer = "erc20-transfer"
	// SourceVaultWithdraw is a FrogVault Withdrawn event.
	SourceVaultWithdraw = "vault-withdraw"
	// SourceOwnerCall is a transfer out of the vault, in a transaction with an OwnerCallExecuted event, that no swap
	// or Withdrawn event explains: the owner moved tokens with ownerExecute.
	SourceOwnerCall = "owner-call"
	// SourceTransferOut is any other unexplained transfer out of the vault.
	SourceTransferOut = "transfer-out"
)

// Event kinds.
const (
	EventExecuted  = "executed"
	EventWithdrawn = "withdrawn"
	EventOwnerCall = "owner-call"
)

// Partial pricing reasons, as codes in pricing.partialReasons. Callers may add their own codes through
// Input.ExtraPartialReasons.
const (
	// ReasonPriceMissing: a token the vault holds has no usable round at or before now.
	ReasonPriceMissing = "price-missing"
	// ReasonPriceStale: a token the vault holds has a round older than its maxStaleness.
	ReasonPriceStale = "price-stale"
	// ReasonFlowUnpriced: a deposit or withdrawal had no fresh round at its block time, so the USD totals leave it out.
	ReasonFlowUnpriced = "flow-unpriced"
	// ReasonBalanceMismatch: the deposits, withdrawals, and swaps replayed from the logs disagree with balanceOf.
	ReasonBalanceMismatch = "balance-replay-mismatch"
	// ReasonBalanceUnread: balanceOf was not read for a token, so its replayed balance stands in.
	ReasonBalanceUnread = "balance-unread"
	// ReasonHoldUnpriced: the held-deposits comparison needs a price, at a withdrawal or now, of a token the vault
	// held only in the comparison, and it is not fresh there. The comparison fields are null.
	ReasonHoldUnpriced = "hold-unpriced"
)

// Unix is a time in unix seconds, a decimal string in JSON.
type Unix uint64

// MarshalJSON writes the decimal string.
func (u Unix) MarshalJSON() ([]byte, error) { return json.Marshal(strconv.FormatUint(uint64(u), 10)) }

// UnmarshalJSON reads a canonical decimal string.
func (u *Unix) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return err
	}
	if !uintRE.MatchString(s) || len(s) > 13 {
		return fmt.Errorf("money: bad unix time %q", s)
	}
	v, err := strconv.ParseUint(s, 10, 64)
	if err != nil {
		return err
	}
	*u = Unix(v)
	return nil
}

// Loc locates a log in chain order. Facts sort by (Block, LogIndex); a transaction's logs are contiguous.
type Loc struct {
	Block    uint64      `json:"block"`
	LogIndex uint        `json:"logIndex"`
	TxHash   common.Hash `json:"txHash"`
	Time     Unix        `json:"time"`
}

func (l Loc) before(o Loc) bool {
	if l.Block != o.Block {
		return l.Block < o.Block
	}
	return l.LogIndex < o.LogIndex
}

// Transfer is an ERC-20 Transfer log in which the vault is the sender or the recipient.
type Transfer struct {
	Token     common.Address `json:"token"`
	From      common.Address `json:"from"`
	To        common.Address `json:"to"`
	AmountRaw string         `json:"amountRaw"`
	Loc
}

// Event is a vault log that explains token movements: an Executed swap, a Withdrawn, or an OwnerCallExecuted.
type Event struct {
	Kind string `json:"kind"`
	// Executed: the vault paid AmountIn of TokenIn and received AmountOut of TokenOut.
	TokenIn   *common.Address `json:"tokenIn,omitempty"`
	TokenOut  *common.Address `json:"tokenOut,omitempty"`
	AmountIn  string          `json:"amountIn,omitempty"`
	AmountOut string          `json:"amountOut,omitempty"`
	GrantID   string          `json:"grantId,omitempty"`
	// Withdrawn: the owner sent AmountRaw of Token to To.
	Token     *common.Address `json:"token,omitempty"`
	To        *common.Address `json:"to,omitempty"`
	AmountRaw string          `json:"amountRaw,omitempty"`
	// OwnerCallExecuted: the target of the owner's call.
	Target *common.Address `json:"target,omitempty"`
	Loc
}

// Token is a token's metadata and its configured Chainlink USD feed. Feed is nil when the indexer has no feed for it.
type Token struct {
	Address      common.Address  `json:"address"`
	Symbol       string          `json:"symbol"`
	Decimals     uint8           `json:"decimals"`
	Feed         *common.Address `json:"feed"`
	MaxStaleness uint64          `json:"maxStaleness"`
}

// Round is one Chainlink round of a feed: getRoundData's roundId, answer, and updatedAt, with the feed's decimals.
type Round struct {
	Feed      common.Address `json:"feed"`
	RoundID   string         `json:"roundId"`
	Answer    string         `json:"answer"`
	Decimals  uint8          `json:"decimals"`
	UpdatedAt Unix           `json:"updatedAt"`
}

// Native is the vault's native coin balance. It has no deposit log and Farmhands cannot trade it, so it is reported
// beside the totals and never priced into them.
type Native struct {
	Symbol     string `json:"symbol"`
	BalanceRaw string `json:"balanceRaw"`
}

var (
	uintRE   = regexp.MustCompile(`^(0|[1-9][0-9]*)$`)
	intRE    = regexp.MustCompile(`^(0|-?[1-9][0-9]*)$`)
	symbolRE = regexp.MustCompile(`^[A-Za-z0-9.]{1,16}$`)
	codeRE   = regexp.MustCompile(`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`)
)

// maxDigits bounds every decimal input, so a malformed fact cannot make the arithmetic unbounded.
const maxDigits = 78

func parseUint(s, what string) (*big.Int, error) {
	if len(s) > maxDigits || !uintRE.MatchString(s) {
		return nil, fmt.Errorf("money: %s %q is not an unsigned decimal", what, s)
	}
	v, _ := new(big.Int).SetString(s, 10)
	return v, nil
}

func parseInt(s, what string) (*big.Int, error) {
	if len(s) > maxDigits+1 || !intRE.MatchString(s) {
		return nil, fmt.Errorf("money: %s %q is not a decimal", what, s)
	}
	v, _ := new(big.Int).SetString(s, 10)
	return v, nil
}

var pow10 = func() [80]*big.Int {
	var out [80]*big.Int
	out[0] = big.NewInt(1)
	for i := 1; i < len(out); i++ {
		out[i] = new(big.Int).Mul(out[i-1], big.NewInt(10))
	}
	return out
}()

// USDE6 is raw × priceE8 / 10^(decimals + 2), rounded toward zero. raw may be negative.
func USDE6(raw, priceE8 *big.Int, decimals uint8) *big.Int {
	v := new(big.Int).Mul(raw, priceE8)
	return v.Quo(v, pow10[int(decimals)+2])
}

// toE8 scales a feed answer with d decimals to 8 decimals, rounding toward zero.
func toE8(answer *big.Int, d uint8) *big.Int {
	switch {
	case d == 8:
		return new(big.Int).Set(answer)
	case d < 8:
		return new(big.Int).Mul(answer, pow10[8-d])
	default:
		return new(big.Int).Quo(answer, pow10[d-8])
	}
}

// Hex is the lowercase hex form the indexer serves.
func Hex(a common.Address) string { return strings.ToLower(a.Hex()) }

func hashHex(h common.Hash) string { return strings.ToLower(h.Hex()) }

func strPtr(v *big.Int) *string {
	s := v.String()
	return &s
}

var errNoToken = errors.New("money: a fact names a token without metadata")
