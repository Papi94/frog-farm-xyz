// Package jcs parses strict I-JSON and serializes it in the RFC 8785 JSON Canonicalization Scheme (JCS).
//
// The parser is deliberately stricter than encoding/json: it rejects invalid UTF-8, lone surrogate escapes, repeated
// member names, numbers outside the IEEE 754 double range, a byte order mark, and nesting deeper than MaxDepth. JSON
// parsers disagree on all of these, so a settings document that two implementations could read differently is never
// accepted. Serialization follows RFC 8785: members sorted by their UTF-16 code units, minimal string escapes, and
// numbers in the ECMAScript Number-to-String form.
package jcs

import (
	"bytes"
	"errors"
	"math"
	"slices"
	"strconv"
	"unicode/utf16"
	"unicode/utf8"
)

// MaxDepth is the deepest nesting of arrays and objects Parse accepts.
const MaxDepth = 32

var (
	// ErrBadJSON is any syntax, encoding, range, or depth failure.
	ErrBadJSON = errors.New("jcs: not strict I-JSON")
	// ErrDuplicateKey means an object repeats a member name.
	ErrDuplicateKey = errors.New("jcs: duplicate member name")
)

// Object is a parsed JSON object. Keys keeps the input order; Canonical sorts them.
type Object struct {
	Keys   []string
	Values map[string]any
}

// Parse returns the value of one strict I-JSON text: nil, bool, float64, string, []any, or *Object.
func Parse(b []byte) (any, error) {
	if !utf8.Valid(b) {
		return nil, ErrBadJSON
	}
	p := &parser{b: b}
	p.ws()
	v, err := p.value(0)
	if err != nil {
		return nil, err
	}
	p.ws()
	if p.i != len(p.b) {
		return nil, ErrBadJSON
	}
	return v, nil
}

// Canonicalize parses b strictly and returns its JCS serialization.
func Canonicalize(b []byte) ([]byte, error) {
	v, err := Parse(b)
	if err != nil {
		return nil, err
	}
	return Marshal(v)
}

// IsCanonical reports whether b is strict I-JSON already in JCS form. The error distinguishes ErrBadJSON and
// ErrDuplicateKey from a valid but non-canonical text (nil error, false).
func IsCanonical(b []byte) (bool, error) {
	c, err := Canonicalize(b)
	if err != nil {
		return false, err
	}
	return bytes.Equal(b, c), nil
}

type parser struct {
	b []byte
	i int
}

func (p *parser) ws() {
	for p.i < len(p.b) {
		switch p.b[p.i] {
		case ' ', '\t', '\n', '\r':
			p.i++
		default:
			return
		}
	}
}

func (p *parser) lit(s string) bool {
	if bytes.HasPrefix(p.b[p.i:], []byte(s)) {
		p.i += len(s)
		return true
	}
	return false
}

func (p *parser) value(depth int) (any, error) {
	if p.i >= len(p.b) {
		return nil, ErrBadJSON
	}
	switch c := p.b[p.i]; {
	case c == '{':
		if depth >= MaxDepth {
			return nil, ErrBadJSON
		}
		return p.object(depth + 1)
	case c == '[':
		if depth >= MaxDepth {
			return nil, ErrBadJSON
		}
		return p.array(depth + 1)
	case c == '"':
		return p.str()
	case c == 't':
		if p.lit("true") {
			return true, nil
		}
	case c == 'f':
		if p.lit("false") {
			return false, nil
		}
	case c == 'n':
		if p.lit("null") {
			return nil, nil
		}
	case c == '-' || (c >= '0' && c <= '9'):
		return p.number()
	}
	return nil, ErrBadJSON
}

func (p *parser) object(depth int) (any, error) {
	p.i++ // {
	o := &Object{Values: map[string]any{}}
	p.ws()
	if p.i < len(p.b) && p.b[p.i] == '}' {
		p.i++
		return o, nil
	}
	for {
		p.ws()
		if p.i >= len(p.b) || p.b[p.i] != '"' {
			return nil, ErrBadJSON
		}
		k, err := p.str()
		if err != nil {
			return nil, err
		}
		p.ws()
		if p.i >= len(p.b) || p.b[p.i] != ':' {
			return nil, ErrBadJSON
		}
		p.i++
		p.ws()
		v, err := p.value(depth)
		if err != nil {
			return nil, err
		}
		if _, dup := o.Values[k]; dup {
			return nil, ErrDuplicateKey
		}
		o.Keys = append(o.Keys, k)
		o.Values[k] = v
		p.ws()
		if p.i >= len(p.b) {
			return nil, ErrBadJSON
		}
		switch p.b[p.i] {
		case ',':
			p.i++
		case '}':
			p.i++
			return o, nil
		default:
			return nil, ErrBadJSON
		}
	}
}

func (p *parser) array(depth int) (any, error) {
	p.i++ // [
	a := []any{}
	p.ws()
	if p.i < len(p.b) && p.b[p.i] == ']' {
		p.i++
		return a, nil
	}
	for {
		p.ws()
		v, err := p.value(depth)
		if err != nil {
			return nil, err
		}
		a = append(a, v)
		p.ws()
		if p.i >= len(p.b) {
			return nil, ErrBadJSON
		}
		switch p.b[p.i] {
		case ',':
			p.i++
		case ']':
			p.i++
			return a, nil
		default:
			return nil, ErrBadJSON
		}
	}
}

func hex4(b []byte) (rune, bool) {
	if len(b) < 4 {
		return 0, false
	}
	var r rune
	for _, c := range b[:4] {
		r <<= 4
		switch {
		case c >= '0' && c <= '9':
			r |= rune(c - '0')
		case c >= 'a' && c <= 'f':
			r |= rune(c-'a') + 10
		case c >= 'A' && c <= 'F':
			r |= rune(c-'A') + 10
		default:
			return 0, false
		}
	}
	return r, true
}

func (p *parser) str() (string, error) {
	p.i++ // opening quote
	var out []byte
	for {
		if p.i >= len(p.b) {
			return "", ErrBadJSON
		}
		c := p.b[p.i]
		switch {
		case c == '"':
			p.i++
			return string(out), nil
		case c < 0x20:
			return "", ErrBadJSON
		case c != '\\':
			out = append(out, c)
			p.i++
			continue
		}
		// Escape.
		if p.i+1 >= len(p.b) {
			return "", ErrBadJSON
		}
		e := p.b[p.i+1]
		p.i += 2
		switch e {
		case '"', '\\', '/':
			out = append(out, e)
		case 'b':
			out = append(out, '\b')
		case 'f':
			out = append(out, '\f')
		case 'n':
			out = append(out, '\n')
		case 'r':
			out = append(out, '\r')
		case 't':
			out = append(out, '\t')
		case 'u':
			r, ok := hex4(p.b[p.i:])
			if !ok {
				return "", ErrBadJSON
			}
			p.i += 4
			if utf16.IsSurrogate(r) {
				// Only a high surrogate followed by an escaped low surrogate forms a character. Anything else is a lone
				// surrogate, which I-JSON forbids.
				if r >= 0xDC00 || !bytes.HasPrefix(p.b[p.i:], []byte(`\u`)) {
					return "", ErrBadJSON
				}
				r2, ok := hex4(p.b[p.i+2:])
				if !ok || r2 < 0xDC00 || r2 > 0xDFFF {
					return "", ErrBadJSON
				}
				p.i += 6
				r = utf16.DecodeRune(r, r2)
			}
			out = utf8.AppendRune(out, r)
		default:
			return "", ErrBadJSON
		}
	}
}

func (p *parser) number() (any, error) {
	start := p.i
	if p.b[p.i] == '-' {
		p.i++
	}
	digits := func() int {
		n := 0
		for p.i < len(p.b) && p.b[p.i] >= '0' && p.b[p.i] <= '9' {
			p.i++
			n++
		}
		return n
	}
	if p.i < len(p.b) && p.b[p.i] == '0' {
		p.i++
	} else if digits() == 0 {
		return nil, ErrBadJSON
	}
	if p.i < len(p.b) && p.b[p.i] == '.' {
		p.i++
		if digits() == 0 {
			return nil, ErrBadJSON
		}
	}
	if p.i < len(p.b) && (p.b[p.i] == 'e' || p.b[p.i] == 'E') {
		p.i++
		if p.i < len(p.b) && (p.b[p.i] == '+' || p.b[p.i] == '-') {
			p.i++
		}
		if digits() == 0 {
			return nil, ErrBadJSON
		}
	}
	f, err := strconv.ParseFloat(string(p.b[start:p.i]), 64)
	if err != nil || math.IsInf(f, 0) {
		// Out of the double range: I-JSON forbids it, and JavaScript would read it as Infinity.
		return nil, ErrBadJSON
	}
	return f, nil
}

// Marshal serializes a value from Parse (or built from the same types) in JCS form.
func Marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	if err := write(&buf, v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func write(buf *bytes.Buffer, v any) error {
	switch x := v.(type) {
	case nil:
		buf.WriteString("null")
	case bool:
		if x {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
	case float64:
		s, err := FormatNumber(x)
		if err != nil {
			return err
		}
		buf.WriteString(s)
	case string:
		writeString(buf, x)
	case []any:
		buf.WriteByte('[')
		for i, e := range x {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := write(buf, e); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
	case *Object:
		keys := slices.Clone(x.Keys)
		slices.SortFunc(keys, compareUTF16)
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeString(buf, k)
			buf.WriteByte(':')
			if err := write(buf, x.Values[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
	default:
		return ErrBadJSON
	}
	return nil
}

// compareUTF16 orders member names by their UTF-16 code units, as RFC 8785 requires.
func compareUTF16(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}

func writeString(buf *bytes.Buffer, s string) {
	buf.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			buf.WriteString(`\"`)
		case '\\':
			buf.WriteString(`\\`)
		case '\b':
			buf.WriteString(`\b`)
		case '\f':
			buf.WriteString(`\f`)
		case '\n':
			buf.WriteString(`\n`)
		case '\r':
			buf.WriteString(`\r`)
		case '\t':
			buf.WriteString(`\t`)
		default:
			if r < 0x20 {
				const hexd = "0123456789abcdef"
				buf.WriteString(`\u00`)
				buf.WriteByte(hexd[r>>4])
				buf.WriteByte(hexd[r&0xf])
			} else {
				buf.WriteRune(r)
			}
		}
	}
	buf.WriteByte('"')
}

// FormatNumber renders a double as ECMAScript's Number.prototype.toString does, which RFC 8785 adopts. NaN and the
// infinities have no JSON form.
func FormatNumber(f float64) (string, error) {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return "", ErrBadJSON
	}
	if f == 0 {
		return "0", nil // also -0
	}
	sign := ""
	if f < 0 {
		sign, f = "-", -f
	}
	// The shortest decimal that round-trips, as d.ddde±x. ECMAScript picks the same digits.
	e := strconv.FormatFloat(f, 'e', -1, 64)
	mant, expStr, _ := cutByte(e, 'e')
	digits := mant[:1]
	if len(mant) > 2 {
		digits += mant[2:]
	}
	exp, err := strconv.Atoi(expStr)
	if err != nil {
		return "", err
	}
	k := len(digits)
	n := exp + 1 // the decimal point sits after n digits
	var out string
	switch {
	case k <= n && n <= 21:
		out = digits + zeros(n-k)
	case 0 < n && n <= 21:
		out = digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		out = "0." + zeros(-n) + digits
	default:
		es := "+"
		if n-1 < 0 {
			es = "-"
		}
		ev := n - 1
		if ev < 0 {
			ev = -ev
		}
		if k == 1 {
			out = digits + "e" + es + strconv.Itoa(ev)
		} else {
			out = digits[:1] + "." + digits[1:] + "e" + es + strconv.Itoa(ev)
		}
	}
	return sign + out, nil
}

func cutByte(s string, c byte) (string, string, bool) {
	if i := bytes.IndexByte([]byte(s), c); i >= 0 {
		return s[:i], s[i+1:], true
	}
	return s, "", false
}

func zeros(n int) string {
	return string(bytes.Repeat([]byte{'0'}, n))
}
