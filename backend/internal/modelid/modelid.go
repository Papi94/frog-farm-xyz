// Package modelid holds the single rule for a provider model identifier. Every schema that carries a model uses it
// (schemas/decisions/decision.v1, schemas/farmhands/stock-trader.v1, and the decision and hold report payloads, as
// $defs.model or the same pattern), and every Go validator of those documents calls Valid, so a model the provider
// accepts is also one a report may carry.
package modelid

import "regexp"

// MaxLen is the longest identifier in bytes.
const MaxLen = 64

// Pattern and NoLetterPattern are the schemas' "pattern" and "not": {"pattern"} for a model.
const (
	Pattern         = `^[a-z0-9][a-z0-9_-]*(\.[0-9][a-z0-9_-]*)*(/[a-z0-9][a-z0-9_-]*(\.[0-9][a-z0-9_-]*)*)*$`
	NoLetterPattern = `(^|/)[0-9._-]*(/|$)`
)

var (
	re         = regexp.MustCompile(Pattern)
	noLetterRe = regexp.MustCompile(NoLetterPattern)
)

// Valid reports whether s is a provider model identifier, such as "jev-1.15.0-rc1" or "typesafe/jev-1.14": 1 to 64
// bytes of lowercase letters, digits, '.', '-', '_', and '/'. '/' separates segments; each segment starts with a
// letter or digit and contains at least one letter, and each '.' is followed by a digit. With no ':', '@', or
// whitespace it cannot carry a URL, host:port, or credentials, and the '.' and letter rules keep out dotted hostnames
// such as "rpc.example.com" and IP addresses such as "10.0.0.1".
func Valid(s string) bool {
	return s != "" && len(s) <= MaxLen && re.MatchString(s) && !noLetterRe.MatchString(s)
}
