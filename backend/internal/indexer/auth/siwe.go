// Package auth implements "Sign in with your wallet" for the indexer's read API: EIP-4361 (Sign-In with Ethereum)
// messages, single-use nonces, EOA and ERC-1271 signature checks, server-side sessions in an HttpOnly cookie, and the
// vault-owner check that gates owner-only data. See design.md, "Sign in with your wallet".
//
// Agents never use this package. They authenticate every write with EIP-712 operator and reporter signatures.
package auth

import (
	"errors"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// MaxMessageBytes bounds an EIP-4361 message. Ours are about 450 bytes.
const MaxMessageBytes = 2048

// The fixed lines of an EIP-4361 message.
const (
	preambleSuffix = " wants you to sign in with your Ethereum account:"
	tagURI         = "URI: "
	tagVersion     = "Version: "
	tagChainID     = "Chain ID: "
	tagNonce       = "Nonce: "
	tagIssuedAt    = "Issued At: "
	tagExpiration  = "Expiration Time: "
	tagNotBefore   = "Not Before: "
	tagRequestID   = "Request ID: "
	tagResources   = "Resources:"
	resourcePrefix = "- "
)

// Message is a parsed EIP-4361 message. Timestamps keep their exact text so String rebuilds the signed bytes.
type Message struct {
	// Scheme is the optional URI scheme before the domain, such as "https"; empty when absent.
	Scheme    string
	Domain    string
	Address   common.Address
	Statement string // empty when absent
	URI       string
	Version   string
	ChainID   uint64
	Nonce     string
	IssuedAt  string
	// Optional fields are empty when absent.
	ExpirationTime string
	NotBefore      string
	RequestID      *string
	Resources      []string
}

// ParseError is a message that does not follow the EIP-4361 grammar.
type ParseError struct{ Reason string }

func (e *ParseError) Error() string { return "siwe: " + e.Reason }

func perr(reason string) error { return &ParseError{Reason: reason} }

var (
	schemeRE = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.-]*$`)
	// authority = [ userinfo "@" ] host [ ":" port ] (RFC 3986). The host is a reg-name or an IP literal.
	authorityRE = regexp.MustCompile(`^(?:[A-Za-z0-9\-._~!$&'()*+,;=:]|%[0-9A-Fa-f]{2})*@?` +
		`(?:\[[0-9A-Fa-f:.]+\]|(?:[A-Za-z0-9\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})+)(?::[0-9]{1,5})?$`)
	addressRE = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	// statement = *( reserved / unreserved / " " ): RFC 3986 reserved and unreserved characters and the space.
	statementRE = regexp.MustCompile(`^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;= ]+$`)
	nonceRE     = regexp.MustCompile(`^[A-Za-z0-9]{8,64}$`)
	chainIDRE   = regexp.MustCompile(`^[1-9][0-9]{0,19}$`)
	// request-id = *pchar
	requestIDRE = regexp.MustCompile(`^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})*$`)
	// An RFC 3339 date-time; time.Parse then checks the calendar.
	dateTimeRE = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})$`)
	// uriCharsRE is the RFC 3986 URI character set; url.Parse then checks the structure.
	uriCharsRE = regexp.MustCompile(`^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$`)
)

// ParseMessage parses an EIP-4361 message strictly: LF line endings only, the fields in the order the ABNF gives,
// an EIP-55 checksummed address, and no trailing newline. Rebuilding the parsed message must give back the input
// byte for byte, so there is exactly one accepted text for each message.
func ParseMessage(s string) (Message, error) {
	if len(s) > MaxMessageBytes {
		return Message{}, perr("message too long")
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '\n' {
			continue
		}
		if c < 0x20 || c > 0x7e {
			return Message{}, perr("message has a control or non-ASCII character")
		}
	}
	lines := strings.Split(s, "\n")
	next := 0
	line := func() (string, bool) {
		if next >= len(lines) {
			return "", false
		}
		next++
		return lines[next-1], true
	}
	var m Message

	first, _ := line()
	prefix, found := strings.CutSuffix(first, preambleSuffix)
	if !found || prefix == "" {
		return Message{}, perr("missing preamble")
	}
	if scheme, rest, ok := strings.Cut(prefix, "://"); ok {
		if !schemeRE.MatchString(scheme) {
			return Message{}, perr("bad scheme")
		}
		m.Scheme, prefix = scheme, rest
	}
	if !authorityRE.MatchString(prefix) {
		return Message{}, perr("bad domain")
	}
	m.Domain = prefix

	addr, _ := line()
	if !addressRE.MatchString(addr) {
		return Message{}, perr("bad address")
	}
	m.Address = common.HexToAddress(addr)
	if m.Address.Hex() != addr {
		return Message{}, perr("address is not EIP-55 checksummed")
	}
	if l, ok := line(); !ok || l != "" {
		return Message{}, perr("missing blank line after the address")
	}
	// [ statement LF ] LF
	l, _ := line()
	if l != "" {
		if !statementRE.MatchString(l) {
			return Message{}, perr("bad statement")
		}
		m.Statement = l
		if l, ok := line(); !ok || l != "" {
			return Message{}, perr("missing blank line after the statement")
		}
	}

	field := func(tag string) (string, error) {
		l, ok := line()
		if !ok || !strings.HasPrefix(l, tag) {
			return "", perr("missing " + strings.TrimSuffix(strings.TrimSpace(tag), ":"))
		}
		return l[len(tag):], nil
	}
	var err error
	if m.URI, err = field(tagURI); err != nil {
		return Message{}, err
	}
	if !validURI(m.URI) {
		return Message{}, perr("bad URI")
	}
	if m.Version, err = field(tagVersion); err != nil {
		return Message{}, err
	}
	if m.Version != "1" {
		return Message{}, perr("unsupported version")
	}
	cid, err := field(tagChainID)
	if err != nil {
		return Message{}, err
	}
	if !chainIDRE.MatchString(cid) {
		return Message{}, perr("bad chain ID")
	}
	if m.ChainID, err = strconv.ParseUint(cid, 10, 64); err != nil {
		return Message{}, perr("bad chain ID")
	}
	if m.Nonce, err = field(tagNonce); err != nil {
		return Message{}, err
	}
	if !nonceRE.MatchString(m.Nonce) {
		return Message{}, perr("bad nonce")
	}
	if m.IssuedAt, err = field(tagIssuedAt); err != nil {
		return Message{}, err
	}
	if _, err := parseTime(m.IssuedAt); err != nil {
		return Message{}, perr("bad issued-at")
	}

	// Optional fields, each at most once and in this order.
	if next < len(lines) && strings.HasPrefix(lines[next], tagExpiration) {
		m.ExpirationTime, _ = field(tagExpiration)
		if _, err := parseTime(m.ExpirationTime); err != nil {
			return Message{}, perr("bad expiration time")
		}
	}
	if next < len(lines) && strings.HasPrefix(lines[next], tagNotBefore) {
		m.NotBefore, _ = field(tagNotBefore)
		if _, err := parseTime(m.NotBefore); err != nil {
			return Message{}, perr("bad not-before")
		}
	}
	if next < len(lines) && strings.HasPrefix(lines[next], tagRequestID) {
		id, _ := field(tagRequestID)
		if !requestIDRE.MatchString(id) {
			return Message{}, perr("bad request ID")
		}
		m.RequestID = &id
	}
	if next < len(lines) && lines[next] == tagResources {
		next++
		for next < len(lines) {
			r, ok := strings.CutPrefix(lines[next], resourcePrefix)
			if !ok || !validURI(r) {
				return Message{}, perr("bad resource")
			}
			m.Resources = append(m.Resources, r)
			next++
		}
	}
	if next != len(lines) {
		return Message{}, perr("unexpected line " + strconv.Itoa(next+1))
	}
	if m.String() != s {
		return Message{}, perr("message is not in canonical form")
	}
	return m, nil
}

// String renders the message in the EIP-4361 format. For a parsed message it returns the signed text.
func (m Message) String() string {
	var b strings.Builder
	if m.Scheme != "" {
		b.WriteString(m.Scheme + "://")
	}
	b.WriteString(m.Domain + preambleSuffix + "\n")
	b.WriteString(m.Address.Hex() + "\n\n")
	if m.Statement != "" {
		b.WriteString(m.Statement + "\n")
	}
	b.WriteString("\n")
	b.WriteString(tagURI + m.URI + "\n")
	b.WriteString(tagVersion + m.Version + "\n")
	b.WriteString(tagChainID + strconv.FormatUint(m.ChainID, 10) + "\n")
	b.WriteString(tagNonce + m.Nonce + "\n")
	b.WriteString(tagIssuedAt + m.IssuedAt)
	if m.ExpirationTime != "" {
		b.WriteString("\n" + tagExpiration + m.ExpirationTime)
	}
	if m.NotBefore != "" {
		b.WriteString("\n" + tagNotBefore + m.NotBefore)
	}
	if m.RequestID != nil {
		b.WriteString("\n" + tagRequestID + *m.RequestID)
	}
	if len(m.Resources) > 0 {
		b.WriteString("\n" + tagResources)
		for _, r := range m.Resources {
			b.WriteString("\n" + resourcePrefix + r)
		}
	}
	return b.String()
}

// parseTime parses an RFC 3339 date-time.
func parseTime(s string) (time.Time, error) {
	if !dateTimeRE.MatchString(s) {
		return time.Time{}, errors.New("not an RFC 3339 date-time")
	}
	return time.Parse(time.RFC3339Nano, s)
}

// validURI accepts an absolute RFC 3986 URI.
func validURI(s string) bool {
	if !uriCharsRE.MatchString(s) {
		return false
	}
	u, err := url.Parse(s)
	return err == nil && u.Scheme != "" && schemeRE.MatchString(u.Scheme)
}
