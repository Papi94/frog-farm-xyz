package auth

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
)

// Every ERC-1271 isValidSignature call carries an explicit gas limit, so a gas-burning wallet contract cannot hold a
// contract-check slot with the node's full RPC gas cap.
func TestERC1271GasCap(t *testing.T) {
	wallet := common.HexToAddress("0x5afe00000000000000000000000000000000cafe")
	walletSig := bytes.Repeat([]byte{0xab}, 130)
	for _, c := range []struct {
		set, want uint64
	}{{0, DefaultContractCallGas}, {1_000_000, 1_000_000}} {
		r := newRig(t, func(cfg *Config) { cfg.ContractCallGas = c.set })
		r.caller.valid[wallet] = walletSig
		m := r.message(r.nonce())
		m.Address = wallet
		if rec := r.verify(m.String(), hexutil.Encode(walletSig)); rec.Code != http.StatusOK {
			t.Fatalf("gas %d: %d %s", c.set, rec.Code, rec.Body)
		}
		r.caller.mu.Lock()
		gas := append([]uint64(nil), r.caller.gas...)
		r.caller.mu.Unlock()
		if len(gas) != 1 || gas[0] != c.want {
			t.Fatalf("gas %d: CallMsg.Gas %v, want [%d]", c.set, gas, c.want)
		}
	}
	if DefaultContractCallGas != 500_000 {
		t.Fatalf("default gas %d", DefaultContractCallGas)
	}
	for _, g := range []uint64{MinContractCallGas - 1, MaxContractCallGas + 1} {
		if _, err := New(Config{ChainID: testChain, Origins: []string{testOrigin}, ContractCallGas: g}); err == nil ||
			!strings.Contains(err.Error(), "gas") {
			t.Fatalf("gas %d accepted: %v", g, err)
		}
	}
}

// The logout CSRF token is compared in constant time and still accepts only the exact token.
func TestLogoutCSRFConstantTimeCompare(t *testing.T) {
	r := newRig(t)
	msg := r.message(r.nonce()).String()
	rec := r.verify(msg, r.sign(msg))
	if rec.Code != http.StatusOK {
		t.Fatalf("verify: %d %s", rec.Code, rec.Body)
	}
	c := sessionCookie(t, rec)
	csrf := *decodeSession(t, rec).CSRFToken
	cookie := c.Name + "=" + c.Value
	logout := func(token string) *httptest.ResponseRecorder {
		return r.do(http.MethodPost, PathLogout, []byte("{}"), "Origin", testOrigin, HeaderAuth, "1", HeaderCSRF, token,
			"Cookie", cookie, "Content-Type", "application/json")
	}
	flip := []byte(csrf)
	flip[len(flip)-1] ^= 1
	for name, bad := range map[string]string{
		"empty": "", "same length, last byte differs": string(flip), "prefix": csrf[:len(csrf)-1],
		"longer": csrf + "a", "case swapped": swapCase(csrf),
	} {
		if bad == csrf {
			continue // a token with no letters is unchanged by swapCase
		}
		if rec := logout(bad); errCode(rec) != "csrf-token-mismatch" {
			t.Fatalf("%s: %d %s", name, rec.Code, rec.Body)
		}
		if _, ok := r.svc.SessionFrom(withCookie(c)); !ok {
			t.Fatalf("%s: a refused logout ended the session", name)
		}
	}
	if rec := logout(csrf); rec.Code != http.StatusOK || decodeSession(t, rec).SignedIn {
		t.Fatalf("exact token: %d %s", rec.Code, rec.Body)
	}
	if _, ok := r.svc.SessionFrom(withCookie(c)); ok {
		t.Fatal("session survived logout")
	}
}

// Logout is throttled per client, on its own bucket.
func TestLogoutRateLimit(t *testing.T) {
	r := newRig(t, func(c *Config) { c.NoncePerMinute, c.NonceBurst = 6, 3 })
	post := func() int {
		return r.do(http.MethodPost, PathLogout, []byte("{}"), "Origin", testOrigin, HeaderAuth, "1",
			"Content-Type", "application/json").Code
	}
	for i := range 3 {
		if code := post(); code != http.StatusOK {
			t.Fatalf("logout %d: %d", i, code)
		}
	}
	rec := r.do(http.MethodPost, PathLogout, []byte("{}"), "Origin", testOrigin, HeaderAuth, "1", "Content-Type", "application/json")
	if rec.Code != http.StatusTooManyRequests || errCode(rec) != "rate-limited" || rec.Header().Get("Retry-After") == "" {
		t.Fatalf("4th logout: %d %s %v", rec.Code, rec.Body, rec.Header())
	}
	// Another client is unaffected, and sign-in nonces have their own bucket.
	r.ip = "203.0.113.200"
	if code := post(); code != http.StatusOK {
		t.Fatalf("other client: %d", code)
	}
	r.ip = "203.0.113.9"
	r.nonce()
}

// swapCase flips the case of every ASCII letter.
func swapCase(s string) string {
	b := []byte(s)
	for i, c := range b {
		switch {
		case c >= 'a' && c <= 'z':
			b[i] = c - 32
		case c >= 'A' && c <= 'Z':
			b[i] = c + 32
		}
	}
	return string(b)
}
