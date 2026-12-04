package jcs

import (
	"errors"
	"math"
	"strings"
	"testing"
)

// TestRFC8785Examples checks the examples from RFC 8785 sections 3.2.2 and 3.2.3.
func TestRFC8785Examples(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{
			esc(`{"numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
			  "string": "%u20ac$%u000F%u000aA'%u0042%u0022%u005c\\\"\/",
			  "literals": [null, true, false]}`),
			"{\"literals\":[null,true,false],\"numbers\":[333333333.3333333,1e+30,4.5,0.002,1e-27],\"string\":\"\xe2\x82\xac$" + esc("%u000f") + "\\nA'B\\\"\\\\\\\\\\\"/\"}",
		},
		{
			esc(`{"%u20ac": "Euro Sign", "\r": "Carriage Return", "%ufb33": "Hebrew Letter Dalet With Dagesh",
			  "1": "One", "%ud83d%ude00": "Emoji: Grinning Face", "%u0080": "Control", "%u00f6": "Latin Small Letter O With Diaeresis"}`),
			"{\"\\r\":\"Carriage Return\",\"1\":\"One\",\"\xc2\x80\":\"Control\",\"\xc3\xb6\":\"Latin Small Letter O With Diaeresis\",\"\xe2\x82\xac\":\"Euro Sign\",\"\xf0\x9f\x98\x80\":\"Emoji: Grinning Face\",\"\xef\xac\xb3\":\"Hebrew Letter Dalet With Dagesh\"}",
		},
	} {
		got, err := Canonicalize([]byte(c.in))
		if err != nil {
			t.Fatalf("%s: %v", c.in, err)
		}
		if string(got) != c.want {
			t.Errorf("got  %s\nwant %s", got, c.want)
		}
		if ok, err := IsCanonical(got); !ok || err != nil {
			t.Errorf("output is not canonical: %v %v", ok, err)
		}
	}
}

// TestFormatNumber checks the ECMAScript Number-to-String cases RFC 8785 depends on.
func TestFormatNumber(t *testing.T) {
	for _, c := range []struct {
		f    float64
		want string
	}{
		{0, "0"}, {math.Copysign(0, -1), "0"}, {1, "1"}, {-1, "-1"}, {4.5, "4.5"}, {0.002, "0.002"},
		{1e-27, "1e-27"}, {1e30, "1e+30"}, {1e21, "1e+21"}, {1e20, "100000000000000000000"},
		{123456789012345680000, "123456789012345680000"}, {9007199254740992, "9007199254740992"},
		{9007199254740993, "9007199254740992"}, {0.000001, "0.000001"}, {1e-7, "1e-7"}, {1.5e-7, "1.5e-7"},
		{5e-324, "5e-324"}, {math.MaxFloat64, "1.7976931348623157e+308"}, {333333333.33333329, "333333333.3333333"},
		{0.1, "0.1"}, {pointThree(), "0.30000000000000004"}, {7.5, "7.5"}, {4.25, "4.25"}, {-1.5e300, "-1.5e+300"},
		{295147905179352830000, "295147905179352830000"}, {1.2e21, "1.2e+21"},
	} {
		got, err := FormatNumber(c.f)
		if err != nil || got != c.want {
			t.Errorf("FormatNumber(%v) = %q, %v; want %q", c.f, got, err, c.want)
		}
	}
	for _, f := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
		if _, err := FormatNumber(f); err == nil {
			t.Errorf("FormatNumber(%v) accepted", f)
		}
	}
}

func TestStrictParse(t *testing.T) {
	bad := map[string]string{
		"empty":               ``,
		"whitespace only":     `  `,
		"bom":                 "\xef\xbb\xbf{}",
		"trailing comma":      `{"a":1,}`,
		"trailing text":       `{} x`,
		"two values":          `{}{}`,
		"single quotes":       `{'a':1}`,
		"unquoted key":        `{a:1}`,
		"leading zero":        `[01]`,
		"plus sign":           `[+1]`,
		"bare dot":            `[1.]`,
		"leading dot":         `[.5]`,
		"bare exponent":       `[1e]`,
		"hex number":          `[0x10]`,
		"nan":                 `[NaN]`,
		"infinity":            `[Infinity]`,
		"overflow":            `[1e309]`,
		"raw control":         "[\"a\x01b\"]",
		"raw newline":         "[\"a\nb\"]",
		"bad escape":          `["\x41"]`,
		"short unicode":       `["\u12"]`,
		"lone high surrogate": `["\ud83d"]`,
		"lone low surrogate":  `["\ude00"]`,
		"reversed pair":       `["\ude00\ud83d"]`,
		"high then text":      `["\ud83dx"]`,
		"invalid utf8":        "[\"\xff\"]",
		"encoded surrogate":   "[\"\xed\xa0\x80\"]",
		"overlong utf8":       "[\"\xc0\xaf\"]",
		"unclosed":            `{"a":1`,
		"comment":             `{"a":1/*x*/}`,
		"too deep":            strings.Repeat("[", MaxDepth+1) + strings.Repeat("]", MaxDepth+1),
		"true prefix":         `[tru]`,
	}
	for name, in := range bad {
		if _, err := Parse([]byte(in)); !errors.Is(err, ErrBadJSON) {
			t.Errorf("%s: got %v, want ErrBadJSON", name, err)
		}
	}
	for name, in := range map[string]string{
		"top level":   `{"a":1,"a":1}`,
		"nested":      `{"x":{"b":true,"b":false}}`,
		"escaped dup": `{"a":1,"a":2}`,
		"in array":    `[{"k":1,"k":2}]`,
	} {
		if _, err := Parse([]byte(in)); !errors.Is(err, ErrDuplicateKey) {
			t.Errorf("%s: got %v, want ErrDuplicateKey", name, err)
		}
	}
	deep := strings.Repeat("[", MaxDepth) + strings.Repeat("]", MaxDepth)
	if _, err := Parse([]byte(deep)); err != nil {
		t.Errorf("depth %d rejected: %v", MaxDepth, err)
	}
}

func TestNonCanonical(t *testing.T) {
	for _, in := range []string{
		`{"b":1,"a":2}`, `{"a": 1}`, `{"a":1.0}`, `{"a":1e2}`, esc(`{"a":"%u0041"}`), `{"a":"\/"}`, `{"a":-0}`,
		"{\"a\":1}\n", esc(`{"a":"%u00e9"}`), `{"a":"\u001F"}`, `[ ]`,
	} {
		ok, err := IsCanonical([]byte(in))
		if err != nil || ok {
			t.Errorf("%s: canonical=%v err=%v; want non-canonical", in, ok, err)
		}
	}
	for _, in := range []string{`{"a":1,"b":[true,null,"x"]}`, `{"a":"\u001f"}`, `{"a":"é"}`, `[]`, `{}`, `"x"`, `0`} {
		if ok, err := IsCanonical([]byte(in)); !ok || err != nil {
			t.Errorf("%s: canonical=%v err=%v; want canonical", in, ok, err)
		}
	}
}

// esc expands %uXXXX to a JSON \uXXXX escape, so test inputs keep their escapes literally.
func esc(s string) string { return strings.ReplaceAll(s, "%u", "\x5cu") }

// pointThree returns 0.1 + 0.2 computed in float64, not as an exact constant.
func pointThree() float64 {
	a, b := 0.1, 0.2
	return a + b
}
