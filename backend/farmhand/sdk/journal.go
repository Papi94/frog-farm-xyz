package sdk

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Journal templates turn a typed reason into one or two plain sentences, such as
// "Bought {amount} of {asset}. {asset} dropped {drop} in 24 hours." A placeholder names a field of the reason, or one
// of the context fields the engine adds: asset (the focus symbol), stable (the stable symbol), and on a trade amount
// (the sized input). Templates use plain words: no parentheses and no dashes used as punctuation, so they read the
// same in the app, in a notification, and aloud.

// MaxTemplateBytes bounds one template.
const MaxTemplateBytes = 240

var builtinJournal = map[Code]string{
	CodeNoPermit:          "Held. There is no live permit to trade {asset}.",
	CodePermitExpired:     "Held. The permit to trade {asset} has ended or was revoked.",
	CodeBudgetSpent:       "Held. The permit budget for {asset} is used up. Renew the permit to keep going.",
	CodeWindow:            "Held. The permit allows no more trades in this window.",
	CodePriceStale:        "Held. The vault price feed for {asset} is out of date, so a fair price cannot be checked.",
	CodeSourceStale:       "Held. Price data from {source} is missing or out of date.",
	CodeTooSmall:          "Held. The trade would be too small to be worth making.",
	CodeOverCap:           "Held. The trade is larger than the permit allows.",
	CodeInvalidIntent:     "Held. The answer from the rules did not pass the runner checks.",
	CodeStrategyError:     "Held. The rules failed to run.",
	CodeConfigError:       "Held. The settings or inputs are not set up correctly.",
	CodeSpreadTooWide:     "Held. The vault lets {token} fill up to {spread} below its oracle price, more than the {limit} this Farmhand accepts.",
	CodeOracleUnchecked:   "Held. The vault price check was off for {token}, and this Farmhand version did not trade such tokens.",
	CodePriceCheckOff:     "Price check off for {token}; using your slippage limit of {limit}.",
	CodeNotPriced:         "{token} has no price feed, so its value is not priced.",
	CodeCrossCheckSkipped: "Did not cross-check the {token} price with Chainlink. It has no feed and its price check is off.",
	CodeBasisUnverified:   "Held the sale. The past trades behind the cost of {asset} could not be matched with the chain yet.",
}

// BuiltinCodes lists the engine's own codes, which always have templates.
func BuiltinCodes() []Code {
	return []Code{CodeNoPermit, CodePermitExpired, CodeBudgetSpent, CodeWindow, CodePriceStale, CodeSourceStale,
		CodeTooSmall, CodeOverCap, CodeInvalidIntent, CodeStrategyError, CodeConfigError, CodeSpreadTooWide, CodeOracleUnchecked,
		CodeBasisUnverified, CodePriceCheckOff, CodeNotPriced, CodeCrossCheckSkipped}
}

// CheckTemplate checks a template: printable text without parentheses, em or en dashes, or control characters, at
// most MaxTemplateBytes, with well-formed {key} placeholders.
func CheckTemplate(t string) error {
	if t == "" || len(t) > MaxTemplateBytes {
		return fmt.Errorf("template must be 1 to %d bytes", MaxTemplateBytes)
	}
	for _, r := range t {
		switch {
		case r == '(' || r == ')':
			return errors.New("template has parentheses")
		case r == '—' || r == '–':
			return errors.New("template has an em or en dash")
		case r < 0x20 || r == 0x7f:
			return errors.New("template has a control character")
		}
	}
	_, err := placeholders(t)
	return err
}

func placeholders(t string) ([]string, error) {
	var keys []string
	rest := t
	for {
		open := strings.IndexByte(rest, '{')
		close := strings.IndexByte(rest, '}')
		if open < 0 {
			if close >= 0 {
				return nil, errors.New("template has an unmatched }")
			}
			return keys, nil
		}
		if close < open {
			return nil, errors.New("template has an unmatched }")
		}
		key := rest[open+1 : close]
		if !keyPattern.MatchString(key) {
			return nil, fmt.Errorf("template placeholder {%s} is not a field key", key)
		}
		keys = append(keys, key)
		rest = rest[close+1:]
	}
}

// Render fills a template's placeholders from fields. Every placeholder must name a field.
func Render(t string, fields []Field) (string, error) {
	if err := CheckTemplate(t); err != nil {
		return "", err
	}
	byKey := make(map[string]Field, len(fields))
	for _, f := range fields {
		if _, dup := byKey[f.Key]; !dup {
			byKey[f.Key] = f
		}
	}
	var b strings.Builder
	rest := t
	for {
		open := strings.IndexByte(rest, '{')
		if open < 0 {
			b.WriteString(rest)
			return b.String(), nil
		}
		close := strings.IndexByte(rest, '}')
		key := rest[open+1 : close]
		f, ok := byKey[key]
		if !ok {
			return "", fmt.Errorf("template needs field %s", key)
		}
		b.WriteString(rest[:open])
		b.WriteString(FormatField(f))
		rest = rest[close+1:]
	}
}

// FormatField renders one field in plain words.
func FormatField(f Field) string {
	switch f.Kind {
	case KindBps:
		return formatBps(f.Int)
	case KindCount:
		return strconv.FormatInt(f.Int, 10)
	case KindSeconds:
		return formatSeconds(f.Int)
	case KindTime:
		return time.Unix(f.Int, 0).UTC().Format("Jan 2 15:04 UTC")
	case KindPriceE8:
		return FormatE8(f.Int)
	case KindProb:
		return formatProb(f.Int)
	case KindAmount:
		return FormatUnits(f.Raw, f.Decimals) + " " + f.Text
	default:
		return f.Text
	}
}

func formatBps(v int64) string {
	neg := v < 0
	if neg {
		v = -v
	}
	s := strconv.FormatInt(v/100, 10)
	if frac := v % 100; frac != 0 {
		s += strings.TrimRight(fmt.Sprintf(".%02d", frac), "0")
	}
	if neg {
		s = "-" + s
	}
	return s + "%"
}

// formatProb renders a probability in basis points as a decimal with two to four places: 4100 is "0.41", 5499 is
// "0.5499", and 10000 is "1.00". It never rounds, so a value just under a bar never reads as the bar.
func formatProb(v int64) string {
	v = min(max(v, 0), 10_000)
	s := fmt.Sprintf("%d.%04d", v/10_000, v%10_000)
	for len(s) > len("0.00") && s[len(s)-1] == '0' {
		s = s[:len(s)-1]
	}
	return s
}

func formatSeconds(s int64) string {
	plural := func(n int64, unit string) string {
		if n == 1 {
			return "1 " + unit
		}
		return strconv.FormatInt(n, 10) + " " + unit + "s"
	}
	switch {
	case s >= 2*86400 && s%86400 == 0:
		return plural(s/86400, "day")
	case s >= 3600 && s%3600 == 0:
		return plural(s/3600, "hour")
	case s >= 3600 && (s%3600)/60 == 0:
		return plural(s/3600, "hour")
	case s >= 3600:
		return plural(s/3600, "hour") + " " + plural((s%3600)/60, "minute")
	case s >= 120:
		return plural(s/60, "minute")
	default:
		return plural(s, "second")
	}
}

// journalLine renders the journal line for a reason with the engine's context fields. It never fails: a missing
// template or field falls back to a fixed sentence, which tests catch through Spec.Validate and the strategy tests.
func journalLine(spec Spec, r Reason, ctx []Field) string {
	t, ok := spec.Journal[r.Code]
	if !ok {
		t, ok = builtinJournal[r.Code]
	}
	if !ok {
		return "Held for a reason this version does not describe yet."
	}
	out, err := Render(t, append(append([]Field(nil), r.Fields...), ctx...))
	if err != nil {
		return "Held for a reason this version does not describe yet."
	}
	return out
}
