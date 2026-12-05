// Package settings implements Farmhand settings: the owner's typed routine for a Farmhand, bound to the owner's
// transaction as an FFS1 calldata suffix (schemas/farmhands/README.md).
//
// It canonicalizes settings with RFC 8785 (package jcs), encodes and decodes the suffix, validates documents against
// the embedded JSON Schemas and the cross-field rules, checks that a transaction binds settings to a vault, and, for
// the runner, re-verifies the indexer's current settings against the chain before every tick (LoadAndVerify).
package settings

import (
	"errors"
	"fmt"
)

// Codes are stable identifiers shared with the TypeScript validators, the indexer API, and the runner's journal.
const (
	// Suffix codec, checked in this order.
	CodeCalldataMalformed = "calldata-malformed"
	CodeSuffixMissing     = "suffix-missing"
	CodeBadMagic          = "bad-magic"
	CodeTruncated         = "truncated"
	CodeTooLarge          = "too-large"
	CodeTrailingBytes     = "trailing-bytes"
	CodeBadJSON           = "bad-json"
	CodeDuplicateKey      = "duplicate-key"
	CodeNotCanonical      = "not-canonical"

	// Document validation.
	CodeSchemaInvalid = "schema-invalid"

	// Cross-field rules, in rule order.
	CodeAssetIsStable        = "asset-is-stable"
	CodeDuplicateAsset       = "basket-duplicate-asset"
	CodeTriggerDuplicate     = "trigger-duplicate"
	CodeBasketSum            = "basket-sum"
	CodeBasketTargetTotal    = "basket-target-total"
	CodeTrimNotAboveTarget   = "trim-not-above-target"
	CodeBandOutsideRange     = "band-outside-range"
	CodeExecutionUnavailable = "execution-unavailable"
	CodeChainMismatch        = "chain-mismatch"
	CodeBuyNotGranted        = "buy-not-granted"
	CodeSellNotGranted       = "sell-not-granted"
	CodeAmountPrecision      = "amount-precision"
	CodeAmountAboveCap       = "amount-above-cap"
	CodeMaxBuysAboveRate     = "max-buys-above-rate"

	// Token chain facts, checked when the permit includes the vault's token settings. For a token with the vault's
	// price check on, a default Farmhand needs the default spread and feed age at most. A token with the check off is
	// accepted and its spread and feed rules are skipped; CodeOracleCheckDisabled now only marks a checked token
	// without a feed, which the vault itself refuses.
	CodeTokenNotAllowed       = "token-not-allowed"
	CodeOracleCheckDisabled   = "oracle-check-disabled"
	CodeVaultOracleRequired   = "vault-oracle-required"
	CodeSpreadAboveDefault    = "spread-above-default"
	CodeStalenessAboveDefault = "staleness-above-default"
	CodeFeedStale             = "feed-stale"
	CodeFeedAnswerInvalid     = "feed-answer-invalid"
	// CodeUnboundedPrice: on a mainnet, a grant with a price-check-off token goes through a plain adapter, so nothing
	// on-chain bounds its price (rule 21).
	CodeUnboundedPrice = "unbounded-price"

	// Binding: whether a transaction proves the vault owner sent the settings.
	CodeTxFailed     = "tx-failed"
	CodeWrongTarget  = "wrong-target"
	CodeNotOwner     = "not-owner"
	CodeNoOwnerEvent = "no-owner-event"
)

// Error carries a code from this package. Detail is for logs and never contains settings text.
type Error struct {
	Code   string
	Detail string
}

func (e *Error) Error() string {
	if e.Detail == "" {
		return "settings: " + e.Code
	}
	return fmt.Sprintf("settings: %s: %s", e.Code, e.Detail)
}

func fail(code, detail string) error { return &Error{Code: code, Detail: detail} }

// CodeOf returns the code of an *Error in err's chain, or "" for any other error.
func CodeOf(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}
