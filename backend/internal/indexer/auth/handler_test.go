package auth

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"
)

const (
	testOrigin = "https://frogfarm.xyz"
	testChain  = 296
)

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

// fakeCaller answers isValidSignature for contract wallets.
type fakeCaller struct {
	mu    sync.Mutex
	valid map[common.Address][]byte // wallet -> the signature it accepts
	err   error
	calls int
	gas   []uint64 // the Gas of every call
}

func (f *fakeCaller) CallContract(ctx context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	f.gas = append(f.gas, msg.Gas)
	if f.err != nil {
		return nil, f.err
	}
	want, ok := f.valid[*msg.To]
	if !ok {
		return nil, nil // an EOA: empty result
	}
	if !bytes.Equal(msg.Data[:4], erc1271Magic[:]) {
		return nil, errors.New("unexpected selector")
	}
	// Decode isValidSignature(bytes32, bytes).
	n := new(big.Int).SetBytes(msg.Data[4+64 : 4+96]).Int64()
	sig := msg.Data[4+96 : 4+96+n]
	out := make([]byte, 32)
	if bytes.Equal(sig, want) {
		copy(out, erc1271Magic[:])
	} else {
		copy(out, []byte{0xff, 0xff, 0xff, 0xff})
	}
	return out, nil
}

type rig struct {
	t      *testing.T
	svc    *Service
	clk    *clock
	caller *fakeCaller
	key    *ecdsa.PrivateKey
	addr   common.Address
	ip     string
	// rotate gives each verify its own client address, so tests of other checks do not trip the per-client
	// limits; the limit tests turn it off.
	rotate bool
	seq    int
}

func newRig(t *testing.T, mod ...func(*Config)) *rig {
	t.Helper()
	clk := &clock{t: time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)}
	fc := &fakeCaller{valid: map[common.Address][]byte{}}
	cfg := Config{ChainID: testChain, Origins: []string{testOrigin, "http://localhost:3000"}, Caller: fc, Now: clk.now,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	for _, m := range mod {
		m(&cfg)
	}
	svc, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	k, _ := crypto.ToECDSA(crypto.Keccak256([]byte("frog-farm siwe vector key 1")))
	return &rig{t: t, svc: svc, clk: clk, caller: fc, key: k, addr: crypto.PubkeyToAddress(k.PublicKey), ip: "203.0.113.9", rotate: true}
}

func (r *rig) do(method, path string, body []byte, hdr ...string) *httptest.ResponseRecorder {
	r.t.Helper()
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	req.RemoteAddr = r.ip + ":5555"
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	r.svc.ServeHTTP(rec, req)
	return rec
}

func (r *rig) nonce() NonceResponse {
	r.t.Helper()
	rec := r.do(http.MethodGet, PathNonce, nil, "Origin", testOrigin)
	if rec.Code != http.StatusOK {
		r.t.Fatalf("nonce: %d %s", rec.Code, rec.Body)
	}
	var n NonceResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &n); err != nil {
		r.t.Fatal(err)
	}
	return n
}

// message builds the message the web client would for n, with edit applied.
func (r *rig) message(n NonceResponse, edit ...func(*Message)) Message {
	m := Message{Domain: "frogfarm.xyz", Address: r.addr, Statement: n.Statement, URI: testOrigin + "/", Version: "1",
		ChainID: n.ChainID, Nonce: n.Nonce, IssuedAt: n.IssuedAt, ExpirationTime: n.ExpirationTime}
	for _, e := range edit {
		e(&m)
	}
	return m
}

func (r *rig) sign(msg string) string {
	sig, err := crypto.Sign(accounts.TextHash([]byte(msg)), r.key)
	if err != nil {
		r.t.Fatal(err)
	}
	sig[64] += 27
	return hexutil.Encode(sig)
}

func (r *rig) verify(msg, sig string, hdr ...string) *httptest.ResponseRecorder {
	r.t.Helper()
	body, _ := json.Marshal(verifyRequest{Message: msg, Signature: sig})
	h := append([]string{"Origin", testOrigin, "Content-Type", "application/json", HeaderAuth, HeaderAuthValue}, hdr...)
	if r.rotate {
		r.seq++
		saved := r.ip
		r.ip = fmt.Sprintf("198.18.%d.%d", r.seq/250, r.seq%250+1)
		defer func() { r.ip = saved }()
	}
	return r.do(http.MethodPost, PathVerify, body, h...)
}

func sessionCookie(t *testing.T, rec *httptest.ResponseRecorder) *http.Cookie {
	t.Helper()
	for _, c := range rec.Result().Cookies() {
		if strings.HasSuffix(c.Name, "ff_session_296") {
			return c
		}
	}
	t.Fatalf("no session cookie in %v", rec.Result().Header)
	return nil
}

func decodeSession(t *testing.T, rec *httptest.ResponseRecorder) SessionResponse {
	t.Helper()
	var s SessionResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &s); err != nil {
		t.Fatal(err)
	}
	return s
}

func errCode(rec *httptest.ResponseRecorder) string {
	var e struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &e)
	return e.Error
}

func TestSignInFlowAndCookieFlags(t *testing.T) {
	r := newRig(t)
	n := r.nonce()
	if len(n.Nonce) != 22 || n.ChainID != testChain || n.Statement != DefaultStatement ||
		n.IssuedAt != "2026-12-05T10:00:00Z" || n.ExpirationTime != "2026-12-06T10:00:00Z" {
		t.Fatalf("nonce %+v", n)
	}
	msg := r.message(n).String()
	rec := r.verify(msg, r.sign(msg))
	if rec.Code != http.StatusOK {
		t.Fatalf("verify: %d %s", rec.Code, rec.Body)
	}
	s := decodeSession(t, rec)
	if !s.SignedIn || *s.Address != r.addr.Hex() || s.ChainID != testChain || *s.ExpiresAt != "2026-12-06T10:00:00Z" || len(*s.CSRFToken) < 30 {
		t.Fatalf("session %+v", s)
	}
	c := sessionCookie(t, rec)
	raw := rec.Header().Get("Set-Cookie")
	for _, want := range []string{"__Host-ff_session_296=", "Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=86400"} {
		if !strings.Contains(raw, want) {
			t.Errorf("Set-Cookie %q lacks %q", raw, want)
		}
	}
	if strings.Contains(raw, "Domain=") || len(c.Value) < 40 {
		t.Errorf("host-only cookie expected, got %q", raw)
	}
	if strings.Contains(rec.Body.String(), c.Value) {
		t.Error("the body echoes the session ID")
	}
	if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("Access-Control-Allow-Credentials") != "true" ||
		rec.Header().Get("Access-Control-Allow-Origin") != testOrigin {
		t.Errorf("headers %v", rec.Header())
	}

	// The session endpoint answers with the cookie, and signed out without it.
	got := r.do(http.MethodGet, PathSession, nil, "Origin", testOrigin, "Cookie", c.Name+"="+c.Value)
	if s2 := decodeSession(t, got); !s2.SignedIn || *s2.Address != r.addr.Hex() {
		t.Fatalf("session read %s", got.Body)
	}
	if s3 := decodeSession(t, r.do(http.MethodGet, PathSession, nil)); s3.SignedIn || s3.Address != nil {
		t.Fatal("signed in without a cookie")
	}
	if sess, ok := r.svc.SessionFrom(withCookie(c)); !ok || sess.Address != r.addr {
		t.Fatal("SessionFrom")
	}

	// The session ends at its expiry.
	r.clk.add(24 * time.Hour)
	if _, ok := r.svc.SessionFrom(withCookie(c)); ok {
		t.Fatal("session outlived its TTL")
	}
}

func withCookie(c *http.Cookie) *http.Request {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.AddCookie(c)
	return req
}

func TestSharedCookieDomain(t *testing.T) {
	r := newRig(t, func(c *Config) { c.CookieDomain = ".frogfarm.xyz" })
	msg := r.message(r.nonce()).String()
	rec := r.verify(msg, r.sign(msg))
	raw := rec.Header().Get("Set-Cookie")
	if !strings.HasPrefix(raw, "__Secure-ff_session_296=") || !strings.Contains(raw, "Domain=frogfarm.xyz") {
		t.Fatalf("Set-Cookie %q", raw)
	}
	if CookieName(295, "") == CookieName(296, "") {
		t.Fatal("chains share a cookie name")
	}
}

func TestReplayIsRefused(t *testing.T) {
	r := newRig(t)
	msg := r.message(r.nonce()).String()
	sig := r.sign(msg)
	if rec := r.verify(msg, sig); rec.Code != http.StatusOK {
		t.Fatalf("first: %d %s", rec.Code, rec.Body)
	}
	if rec := r.verify(msg, sig); rec.Code != http.StatusBadRequest || errCode(rec) != "bad-nonce" {
		t.Fatalf("replay: %d %s", rec.Code, rec.Body)
	}
	// A nonce the indexer never issued.
	forged := r.message(r.nonce(), func(m *Message) { m.Nonce = "NeverIssued12345" }).String()
	if rec := r.verify(forged, r.sign(forged)); errCode(rec) != "bad-nonce" {
		t.Fatalf("unissued nonce: %s", rec.Body)
	}
	// A failed attempt spends the nonce too: a bad signature, then the right one.
	n := r.nonce()
	msg = r.message(n).String()
	other, _ := crypto.GenerateKey()
	bad, _ := crypto.Sign(accounts.TextHash([]byte(msg)), other)
	if rec := r.verify(msg, hexutil.Encode(bad)); errCode(rec) != "bad-signature" {
		t.Fatalf("wrong signer: %s", rec.Body)
	}
	if rec := r.verify(msg, r.sign(msg)); errCode(rec) != "bad-nonce" {
		t.Fatalf("nonce reused after a failure: %s", rec.Body)
	}
	// A nonce is bound to the page that asked for it: one issued to localhost does not work from frogfarm.xyz.
	rec := r.do(http.MethodGet, PathNonce, nil, "Origin", "http://localhost:3000")
	var local NonceResponse
	json.Unmarshal(rec.Body.Bytes(), &local)
	msg = r.message(local).String()
	if rec := r.verify(msg, r.sign(msg)); errCode(rec) != "bad-nonce" {
		t.Fatalf("nonce from another origin: %s", rec.Body)
	}
	// An expired nonce.
	n = r.nonce()
	r.clk.add(DefaultNonceTTL)
	msg = r.message(n).String()
	if rec := r.verify(msg, r.sign(msg)); errCode(rec) != "bad-nonce" {
		t.Fatalf("expired nonce: %s", rec.Body)
	}
}

func TestBindingChecks(t *testing.T) {
	cases := []struct {
		name string
		edit func(*Message)
		code string
	}{
		{"wrong domain", func(m *Message) { m.Domain = "frogfarm.xyz.evil.example" }, "wrong-domain"},
		{"phishing domain with the right URI", func(m *Message) { m.Domain = "evil.example" }, "wrong-domain"},
		{"http scheme for an https origin", func(m *Message) { m.Scheme = "http" }, "wrong-domain"},
		{"wrong URI host", func(m *Message) { m.URI = "https://evil.example/" }, "wrong-uri"},
		{"URI with userinfo", func(m *Message) { m.URI = "https://a@frogfarm.xyz/" }, "wrong-uri"},
		{"wrong chain", func(m *Message) { m.ChainID = 295 }, "wrong-chain"},
		{"another statement", func(m *Message) { m.Statement = "I accept." }, "wrong-statement"},
		{"resources", func(m *Message) { m.Resources = []string{"https://frogfarm.xyz/x"} }, "unsupported-field"},
		{"request ID", func(m *Message) { id := "x"; m.RequestID = &id }, "unsupported-field"},
		{"no expiration", func(m *Message) { m.ExpirationTime = "" }, "missing-expiration"},
		{"expired", func(m *Message) { m.ExpirationTime = "2026-12-05T09:59:59Z" }, "expired"},
		{"expiration past the session TTL", func(m *Message) { m.ExpirationTime = "2026-12-07T10:00:00Z" }, "expiration-too-far"},
		{"issued in the future", func(m *Message) { m.IssuedAt = "2026-12-05T10:05:00Z" }, "bad-issued-at"},
		{"issued long before its nonce", func(m *Message) {
			m.IssuedAt, m.ExpirationTime = "2026-12-05T09:00:00Z", "2026-12-06T09:00:00Z"
		}, "bad-issued-at"},
		{"not yet valid", func(m *Message) { m.NotBefore = "2026-12-05T11:00:00Z" }, "not-yet-valid"},
	}
	for _, c := range cases {
		r := newRig(t)
		msg := r.message(r.nonce(), c.edit).String()
		rec := r.verify(msg, r.sign(msg))
		if rec.Code == http.StatusOK || errCode(rec) != c.code {
			t.Errorf("%s: %d %s, want %s", c.name, rec.Code, rec.Body, c.code)
		}
	}
	// A short expiration shortens the session.
	r := newRig(t)
	msg := r.message(r.nonce(), func(m *Message) { m.ExpirationTime = "2026-12-05T11:00:00Z" }).String()
	rec := r.verify(msg, r.sign(msg))
	if s := decodeSession(t, rec); !s.SignedIn || *s.ExpiresAt != "2026-12-05T11:00:00Z" {
		t.Fatalf("short session %s", rec.Body)
	}
	// localhost signs in with an explicit http scheme.
	r = newRig(t)
	var local NonceResponse
	json.Unmarshal(r.do(http.MethodGet, PathNonce, nil, "Origin", "http://localhost:3000").Body.Bytes(), &local)
	msg = r.message(local, func(m *Message) {
		m.Scheme, m.Domain, m.URI = "http", "localhost:3000", "http://localhost:3000/"
	}).String()
	if rec := r.verify(msg, r.sign(msg), "Origin", "http://localhost:3000"); rec.Code != http.StatusOK {
		t.Fatalf("localhost: %d %s", rec.Code, rec.Body)
	}
	// A malformed message and a malformed signature.
	r = newRig(t)
	if rec := r.verify("hello", "0x00"); errCode(rec) != "bad-message" {
		t.Fatalf("garbage: %s", rec.Body)
	}
	msg = r.message(r.nonce()).String()
	if rec := r.verify(msg, "0xzz"); errCode(rec) != "bad-signature-encoding" {
		t.Fatalf("bad hex: %s", rec.Body)
	}
}

func TestCSRFAndCORS(t *testing.T) {
	r := newRig(t)
	msg := r.message(r.nonce()).String()
	sig := r.sign(msg)
	body, _ := json.Marshal(verifyRequest{Message: msg, Signature: sig})
	// No Origin, a foreign Origin, or no custom header: refused before the nonce is touched.
	if rec := r.do(http.MethodPost, PathVerify, body, "Content-Type", "application/json", HeaderAuth, "1"); errCode(rec) != "origin-not-allowed" {
		t.Fatalf("no origin: %s", rec.Body)
	}
	if rec := r.do(http.MethodPost, PathVerify, body, "Origin", "https://evil.example", "Content-Type", "application/json", HeaderAuth, "1"); errCode(rec) != "origin-not-allowed" ||
		rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("foreign origin: %s %v", rec.Body, rec.Header())
	}
	if rec := r.do(http.MethodPost, PathVerify, body, "Origin", testOrigin, "Content-Type", "application/json"); errCode(rec) != "csrf-header-missing" {
		t.Fatalf("no header: %s", rec.Body)
	}
	// A form post's content type is refused.
	if rec := r.do(http.MethodPost, PathVerify, body, "Origin", testOrigin, "Content-Type", "text/plain", HeaderAuth, "1"); errCode(rec) != "bad-content-type" {
		t.Fatalf("text/plain: %s", rec.Body)
	}
	// Unknown members and oversized bodies.
	if rec := r.do(http.MethodPost, PathVerify, []byte(`{"message":"x","signature":"0x","extra":1}`), "Origin", testOrigin, "Content-Type", "application/json", HeaderAuth, "1"); errCode(rec) != "bad-request" {
		t.Fatalf("extra member: %s", rec.Body)
	}
	if rec := r.do(http.MethodPost, PathVerify, bytes.Repeat([]byte(" "), maxVerifyBody+1), "Origin", testOrigin, "Content-Type", "application/json", HeaderAuth, "1"); errCode(rec) != "bad-request" {
		t.Fatalf("oversized: %s", rec.Body)
	}
	// The nonce survived all of that.
	rec := r.verify(msg, sig)
	if rec.Code != http.StatusOK {
		t.Fatalf("verify: %d %s", rec.Code, rec.Body)
	}
	c := sessionCookie(t, rec)
	csrf := *decodeSession(t, rec).CSRFToken

	// Preflights: allowlisted origins only, with credentials and the custom headers.
	pre := r.do(http.MethodOptions, PathVerify, nil, "Origin", testOrigin, "Access-Control-Request-Method", "POST")
	if pre.Code != http.StatusNoContent || pre.Header().Get("Access-Control-Allow-Credentials") != "true" ||
		!strings.Contains(pre.Header().Get("Access-Control-Allow-Headers"), HeaderAuth) {
		t.Fatalf("preflight %d %v", pre.Code, pre.Header())
	}
	if pre := r.do(http.MethodOptions, PathVerify, nil, "Origin", "https://evil.example", "Access-Control-Request-Method", "POST"); pre.Code != http.StatusForbidden {
		t.Fatalf("foreign preflight %d", pre.Code)
	}
	if rec := r.do(http.MethodGet, PathVerify, nil); rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET verify %d", rec.Code)
	}
	if rec := r.do(http.MethodGet, "/v1/auth/other", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown auth path %d", rec.Code)
	}

	// Logout needs the session's CSRF token.
	cookie := c.Name + "=" + c.Value
	empty := []byte("{}")
	for _, ct := range []string{"", "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"} {
		if rec := r.do(http.MethodPost, PathLogout, empty, "Origin", testOrigin, HeaderAuth, "1", HeaderCSRF, csrf, "Cookie", cookie,
			"Content-Type", ct); errCode(rec) != "bad-content-type" {
			t.Fatalf("logout as %q: %s", ct, rec.Body)
		}
	}
	if rec := r.do(http.MethodPost, PathLogout, nil, "Origin", testOrigin, HeaderAuth, "1", HeaderCSRF, csrf, "Cookie", cookie,
		"Content-Type", "application/json"); errCode(rec) != "bad-request" {
		t.Fatalf("logout without a body: %s", rec.Body)
	}
	if rec := r.do(http.MethodPost, PathLogout, empty, "Origin", testOrigin, HeaderAuth, "1", "Cookie", cookie, "Content-Type", "application/json"); errCode(rec) != "csrf-token-mismatch" {
		t.Fatalf("logout without token: %s", rec.Body)
	}
	if rec := r.do(http.MethodPost, PathLogout, empty, "Origin", testOrigin, HeaderAuth, "1", HeaderCSRF, csrf+"x", "Cookie", cookie, "Content-Type", "application/json"); errCode(rec) != "csrf-token-mismatch" {
		t.Fatalf("logout with a wrong token: %s", rec.Body)
	}
	if rec := r.do(http.MethodPost, PathLogout, nil, "Origin", "https://evil.example", HeaderAuth, "1", HeaderCSRF, csrf, "Cookie", cookie); errCode(rec) != "origin-not-allowed" {
		t.Fatalf("logout from a foreign origin: %s", rec.Body)
	}
	if _, ok := r.svc.SessionFrom(withCookie(c)); !ok {
		t.Fatal("a refused logout ended the session")
	}
	rec = r.do(http.MethodPost, PathLogout, empty, "Origin", testOrigin, HeaderAuth, "1", HeaderCSRF, csrf, "Cookie", cookie, "Content-Type", "application/json")
	if rec.Code != http.StatusOK || decodeSession(t, rec).SignedIn || !strings.Contains(rec.Header().Get("Set-Cookie"), "Max-Age=0") {
		t.Fatalf("logout %d %s %v", rec.Code, rec.Body, rec.Header())
	}
	if _, ok := r.svc.SessionFrom(withCookie(c)); ok {
		t.Fatal("session survived logout")
	}
}

func TestLogoutAllAndPerAddressCap(t *testing.T) {
	r := newRig(t, func(c *Config) { c.MaxSessionsPerAddress = 2 })
	var cookies []*http.Cookie
	var csrf []string
	for range 3 {
		msg := r.message(r.nonce()).String()
		rec := r.verify(msg, r.sign(msg))
		cookies = append(cookies, sessionCookie(t, rec))
		csrf = append(csrf, *decodeSession(t, rec).CSRFToken)
		r.clk.add(time.Second)
	}
	if _, ok := r.svc.SessionFrom(withCookie(cookies[0])); ok {
		t.Fatal("the oldest session survived the per-address cap")
	}
	for _, c := range cookies[1:] {
		if _, ok := r.svc.SessionFrom(withCookie(c)); !ok {
			t.Fatal("a newer session was evicted")
		}
	}
	rec := r.do(http.MethodPost, PathLogout, []byte(`{"all":true}`), "Origin", testOrigin, HeaderAuth, "1",
		HeaderCSRF, csrf[2], "Cookie", cookies[2].Name+"="+cookies[2].Value, "Content-Type", "application/json")
	if rec.Code != http.StatusOK {
		t.Fatalf("logout all: %d %s", rec.Code, rec.Body)
	}
	for _, c := range cookies {
		if _, ok := r.svc.SessionFrom(withCookie(c)); ok {
			t.Fatal("logout all left a session")
		}
	}
	if _, s := r.svc.store.counts(); s != 0 {
		t.Fatalf("%d sessions left", s)
	}
}

func TestERC1271(t *testing.T) {
	r := newRig(t)
	wallet := common.HexToAddress("0x5afe00000000000000000000000000000000cafe")
	walletSig := bytes.Repeat([]byte{0xab}, 130) // two concatenated owner signatures, say
	r.caller.valid[wallet] = walletSig
	sign := func(m Message) string { m.Address = wallet; return m.String() }

	msg := sign(r.message(r.nonce()))
	rec := r.verify(msg, hexutil.Encode(walletSig))
	if rec.Code != http.StatusOK || *decodeSession(t, rec).Address != wallet.Hex() {
		t.Fatalf("contract wallet: %d %s", rec.Code, rec.Body)
	}
	// The wallet refuses another signature.
	msg = sign(r.message(r.nonce()))
	if rec := r.verify(msg, hexutil.Encode(bytes.Repeat([]byte{0xcd}, 65))); errCode(rec) != "bad-signature" {
		t.Fatalf("refused signature: %s", rec.Body)
	}
	// An EOA address with a stranger's signature: the eth_call returns nothing.
	msg = r.message(r.nonce()).String()
	other, _ := crypto.GenerateKey()
	bad, _ := crypto.Sign(accounts.TextHash([]byte(msg)), other)
	if rec := r.verify(msg, hexutil.Encode(bad)); errCode(rec) != "bad-signature" {
		t.Fatalf("EOA mismatch: %s", rec.Body)
	}
	// An RPC failure is "unavailable", not a failed attempt, and does not sign in.
	r.caller.err = errors.New("dial tcp: connection refused")
	msg = sign(r.message(r.nonce()))
	if rec := r.verify(msg, hexutil.Encode(walletSig)); rec.Code != http.StatusServiceUnavailable || errCode(rec) != "signature-check-unavailable" {
		t.Fatalf("RPC down: %d %s", rec.Code, rec.Body)
	}
	// A revert is a refusal.
	r.caller.err = revertErr{}
	msg = sign(r.message(r.nonce()))
	if rec := r.verify(msg, hexutil.Encode(walletSig)); errCode(rec) != "bad-signature" {
		t.Fatalf("revert: %s", rec.Body)
	}
	// Concurrent ERC-1271 checks are bounded: with every slot taken, verify answers busy without a call.
	r.caller.err = nil
	for range MaxContractChecks {
		r.svc.contractSlots <- struct{}{}
	}
	calls := r.caller.calls
	msg = sign(r.message(r.nonce()))
	if rec := r.verify(msg, hexutil.Encode(walletSig)); errCode(rec) != "busy" || r.caller.calls != calls {
		t.Fatalf("slots full: %s", rec.Body)
	}
	for range MaxContractChecks {
		<-r.svc.contractSlots
	}
	// With ERC-1271 off, a contract wallet cannot sign in and no call is made.
	r2 := newRig(t, func(c *Config) { c.Caller = nil })
	msg = r2.message(r2.nonce(), func(m *Message) { m.Address = wallet }).String()
	if rec := r2.verify(msg, hexutil.Encode(walletSig)); errCode(rec) != "bad-signature" || r2.caller.calls != 0 {
		t.Fatalf("1271 off: %s calls=%d", rec.Body, r2.caller.calls)
	}
	// An EOA signature that verifies never reaches the RPC.
	r3 := newRig(t)
	msg = r3.message(r3.nonce()).String()
	if rec := r3.verify(msg, r3.sign(msg)); rec.Code != http.StatusOK || r3.caller.calls != 0 {
		t.Fatalf("EOA made %d calls", r3.caller.calls)
	}
}

type revertErr struct{}

func (revertErr) Error() string          { return "execution reverted" }
func (revertErr) ErrorData() interface{} { return "0x" }

// magicCaller answers isValidSignature with fixed bytes.
type magicCaller []byte

func (m magicCaller) CallContract(context.Context, ethereum.CallMsg, *big.Int) ([]byte, error) {
	return m, nil
}

func TestERC1271ReturnShapes(t *testing.T) {
	wallet := common.HexToAddress("0x5afe00000000000000000000000000000000cafe")
	word := func(b ...byte) []byte { return append(append([]byte{}, b...), make([]byte, 32-len(b))...) }
	for name, c := range map[string]struct {
		out  []byte
		good bool
	}{
		"abi word":         {word(0x16, 0x26, 0xba, 0x7e), true},
		"bare bytes4":      {[]byte{0x16, 0x26, 0xba, 0x7e}, true},
		"empty (an EOA)":   {nil, false},
		"wrong magic":      {word(0xff, 0xff, 0xff, 0xff), false},
		"dirty padding":    {append(word(0x16, 0x26, 0xba, 0x7e)[:31], 1), false},
		"short":            {[]byte{0x16, 0x26, 0xba}, false},
		"bytes4 plus junk": {[]byte{0x16, 0x26, 0xba, 0x7e, 0}, false},
	} {
		err := verifySignature(context.Background(), magicCaller(c.out), wallet, common.Hash{1}, []byte{1, 2, 3}, DefaultContractCallGas)
		if (err == nil) != c.good {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestIsValidSignatureEncoding(t *testing.T) {
	h := common.HexToHash("0x01")
	got := packIsValidSignature(h, []byte{1, 2, 3})
	want := "0x1626ba7e" + "0000000000000000000000000000000000000000000000000000000000000001" +
		"0000000000000000000000000000000000000000000000000000000000000040" +
		"0000000000000000000000000000000000000000000000000000000000000003" +
		"0102030000000000000000000000000000000000000000000000000000000000"
	if hexutil.Encode(got) != want {
		t.Fatalf("got %s", hexutil.Encode(got))
	}
}

func TestNonceRateLimitPerClient(t *testing.T) {
	r := newRig(t, func(c *Config) { c.NoncePerMinute, c.NonceBurst = 6, 3 })
	for i := range 3 {
		if rec := r.do(http.MethodGet, PathNonce, nil, "Origin", testOrigin); rec.Code != http.StatusOK {
			t.Fatalf("nonce %d: %d", i, rec.Code)
		}
	}
	rec := r.do(http.MethodGet, PathNonce, nil, "Origin", testOrigin)
	if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") != "10" {
		t.Fatalf("4th nonce: %d %v", rec.Code, rec.Header())
	}
	// Another client is unaffected; an IPv6 client is keyed by its /64.
	r.ip = "198.51.100.4"
	if rec := r.do(http.MethodGet, PathNonce, nil, "Origin", testOrigin); rec.Code != http.StatusOK {
		t.Fatalf("other client: %d", rec.Code)
	}
	r.ip = "[2001:db8:1:2::1]"
	for range 3 {
		r.do(http.MethodGet, PathNonce, nil, "Origin", testOrigin)
	}
	r.ip = "[2001:db8:1:2::ffff]"
	if rec := r.do(http.MethodGet, PathNonce, nil, "Origin", testOrigin); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("same /64: %d", rec.Code)
	}
	// Tokens refill.
	r.clk.add(10 * time.Second)
	if rec := r.do(http.MethodGet, PathNonce, nil, "Origin", testOrigin); rec.Code != http.StatusOK {
		t.Fatalf("after refill: %d", rec.Code)
	}
	// A foreign page cannot mint nonces.
	if rec := r.do(http.MethodGet, PathNonce, nil, "Origin", "https://evil.example"); rec.Code != http.StatusForbidden {
		t.Fatalf("foreign nonce: %d", rec.Code)
	}
}

func TestClientIPHeader(t *testing.T) {
	r := newRig(t, func(c *Config) { c.ClientIPHeader, c.NoncePerMinute, c.NonceBurst = "CF-Connecting-IP", 1, 1 })
	r.rotate = false
	r.ip = "127.0.0.1" // cloudflared
	if rec := r.do(http.MethodGet, PathNonce, nil, "Origin", testOrigin, "CF-Connecting-IP", "203.0.113.1"); rec.Code != http.StatusOK {
		t.Fatal(rec.Code)
	}
	if rec := r.do(http.MethodGet, PathNonce, nil, "Origin", testOrigin, "CF-Connecting-IP", "203.0.113.2"); rec.Code != http.StatusOK {
		t.Fatal("a second visitor shared the tunnel's bucket")
	}
	if rec := r.do(http.MethodGet, PathNonce, nil, "Origin", testOrigin, "CF-Connecting-IP", "203.0.113.1"); rec.Code != http.StatusTooManyRequests {
		t.Fatal("the first visitor was not limited")
	}
	// The limiter never holds the address itself.
	for k := range r.svc.nonceLim.buckets {
		if strings.Contains(k, "203.0.113") {
			t.Fatal("limiter key holds a client address")
		}
	}
}

func TestFailedVerifyBackoff(t *testing.T) {
	r := newRig(t, func(c *Config) { c.VerifyPerMinute, c.VerifyBurst = 600, 100 })
	r.rotate = false
	bad := func() *httptest.ResponseRecorder { return r.verify("not a message", "0x00") }
	for i := range freeFailures {
		if rec := bad(); errCode(rec) != "bad-message" || rec.Header().Get("Retry-After") != "" {
			t.Fatalf("failure %d: %s %v", i, rec.Body, rec.Header())
		}
	}
	rec := bad() // the 4th failure starts a 1 s lockout
	if errCode(rec) != "bad-message" || rec.Header().Get("Retry-After") != "1" {
		t.Fatalf("4th failure: %s %v", rec.Body, rec.Header())
	}
	// Locked out: even a valid attempt is refused without touching its nonce.
	n := r.nonce()
	msg := r.message(n).String()
	if rec := r.verify(msg, r.sign(msg)); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("during lockout: %d", rec.Code)
	}
	r.clk.add(time.Second)
	if rec := bad(); rec.Header().Get("Retry-After") != "2" {
		t.Fatalf("5th failure: %v", rec.Header())
	}
	r.clk.add(2 * time.Second)
	// Another client is not locked out.
	r.ip = "198.51.100.9"
	if rec := r.verify(msg, r.sign(msg)); rec.Code != http.StatusOK {
		t.Fatalf("other client: %d %s", rec.Code, rec.Body)
	}
	// The lockout is capped.
	r.ip = "203.0.113.9"
	for range 30 {
		r.clk.add(maxLockout)
		bad()
	}
	if blocked, wait := r.svc.fails.blocked(r.svc.keyer.clientKey(httptest.NewRequest("GET", "/", nil)), r.clk.now()); blocked && wait > maxLockout {
		t.Fatalf("lockout %v", wait)
	}
}

func TestVerifyRateLimit(t *testing.T) {
	r := newRig(t, func(c *Config) { c.VerifyPerMinute, c.VerifyBurst = 1, 2 })
	r.rotate = false
	for range 2 {
		msg := r.message(r.nonce()).String()
		if rec := r.verify(msg, r.sign(msg)); rec.Code != http.StatusOK {
			t.Fatal(rec.Code)
		}
	}
	msg := r.message(r.nonce()).String()
	if rec := r.verify(msg, r.sign(msg)); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("3rd verify: %d", rec.Code)
	}
}

func TestNonceAndSessionCaps(t *testing.T) {
	r := newRig(t, func(c *Config) { c.MaxNonces, c.NoncePerMinute, c.NonceBurst, c.MaxSessions = 2, 100, 100, 1 })
	r.nonce()
	r.nonce()
	if rec := r.do(http.MethodGet, PathNonce, nil, "Origin", testOrigin); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("nonce cap: %d", rec.Code)
	}
	r.clk.add(DefaultNonceTTL)
	n := r.nonce() // expired nonces were pruned
	msg := r.message(n).String()
	if rec := r.verify(msg, r.sign(msg)); rec.Code != http.StatusOK {
		t.Fatal(rec.Code)
	}
	r.key, _ = crypto.GenerateKey()
	r.addr = crypto.PubkeyToAddress(r.key.PublicKey)
	msg = r.message(r.nonce()).String()
	if rec := r.verify(msg, r.sign(msg)); rec.Code != http.StatusServiceUnavailable || errCode(rec) != "busy" {
		t.Fatalf("session cap: %d %s", rec.Code, rec.Body)
	}
}

func TestConfigValidation(t *testing.T) {
	for _, c := range []Config{
		{Origins: []string{testOrigin}},
		{ChainID: 1},
		{ChainID: 1, Origins: []string{"https://*.frogfarm.xyz"}},
		{ChainID: 1, Origins: []string{"http://frogfarm.xyz"}},
		{ChainID: 1, Origins: []string{testOrigin}, SessionTTL: 48 * time.Hour},
		{ChainID: 1, Origins: []string{testOrigin}, CookieDomain: "frogfarm"},
		{ChainID: 1, Origins: []string{testOrigin}, Statement: "line\nbreak"},
	} {
		if _, err := New(c); err == nil {
			t.Errorf("accepted %+v", c)
		}
	}
}
