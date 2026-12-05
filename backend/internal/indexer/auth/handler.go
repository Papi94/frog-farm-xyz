package auth

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
)

// Paths of the sign-in endpoints, served on the public read listener.
const (
	PathPrefix  = "/v1/auth/"
	PathNonce   = "/v1/auth/nonce"
	PathVerify  = "/v1/auth/verify"
	PathSession = "/v1/auth/session"
	PathLogout  = "/v1/auth/logout"
)

// Request headers. HeaderAuth must be present on every state-changing request: a custom header makes a cross-origin
// browser send a CORS preflight, which only the allowlisted origins pass. HeaderCSRF carries the session's CSRF token
// on logout.
const (
	HeaderAuth      = "X-Frogfarm-Auth"
	HeaderAuthValue = "1"
	HeaderCSRF      = "X-Frogfarm-CSRF"
)

// DefaultStatement is the statement line every sign-in message must carry, word for word.
const DefaultStatement = "Sign in to Frog Farm to see your vault's private details. This is not a transaction or a permit and costs no gas."

// Defaults and hard limits.
const (
	DefaultSessionTTL   = 24 * time.Hour
	MaxSessionTTL       = 24 * time.Hour
	DefaultNonceTTL     = 5 * time.Minute
	DefaultPerAddress   = 5
	DefaultMaxSessions  = 100_000
	DefaultMaxNonces    = 20_000
	DefaultChainTimeout = 5 * time.Second
	// MaxClockSkew is how far a message's issuedAt may be ahead of the indexer clock, or before its nonce.
	MaxClockSkew = time.Minute
	// MaxContractChecks bounds concurrent ERC-1271 calls; past it, verify answers busy.
	MaxContractChecks = 8
	// DefaultContractCallGas is the gas each ERC-1271 isValidSignature call may use: ample for Safe, Coinbase Smart
	// Wallet, and ERC-4337 accounts. Config.ContractCallGas may set it within [MinContractCallGas, MaxContractCallGas].
	DefaultContractCallGas = 500_000
	MinContractCallGas     = 100_000
	MaxContractCallGas     = 5_000_000
	// maxVerifyBody bounds the verify request body: a message, a signature, and JSON framing.
	maxVerifyBody = 8 << 10
	maxLogoutBody = 256
)

// Config configures sign-in. Zero values take the defaults above.
type Config struct {
	// ChainID is the indexer's chain; a message for any other chain is refused.
	ChainID uint64
	// Origins are the exact web origins allowed to sign in, such as https://frogfarm.xyz. A message's domain and URI
	// must match the request's Origin, which must be one of these.
	Origins   []string
	Statement string
	// SessionTTL is the session lifetime, at most 24 h. A message's expiration time can shorten it.
	SessionTTL time.Duration
	NonceTTL   time.Duration
	// MaxSessionsPerAddress caps live sessions per wallet; signing in again past it ends the oldest.
	MaxSessionsPerAddress int
	MaxSessions           int
	MaxNonces             int
	// CookieDomain is empty for a host-only __Host- cookie on the indexer's own hostname (the default), or a parent
	// domain such as .frogfarm.xyz for a __Secure- cookie shared with its subdomains.
	CookieDomain string
	// ClientIPHeader names the header that carries the client address when the listener is reachable only through a
	// proxy that sets it, such as CF-Connecting-IP behind a Cloudflare Tunnel. Empty means the connection address.
	ClientIPHeader string
	// Per client address: nonces per minute and burst, and verify attempts per minute and burst.
	NoncePerMinute, NonceBurst   int
	VerifyPerMinute, VerifyBurst int
	// GlobalPerMinute and GlobalBurst bound all nonce and verify requests together, which bounds ERC-1271 calls.
	GlobalPerMinute, GlobalBurst int
	// Caller makes the ERC-1271 isValidSignature call. Nil accepts only EOA signatures.
	Caller Caller
	// ChainTimeout bounds the ERC-1271 call.
	ChainTimeout time.Duration
	// ContractCallGas is the gas limit of the ERC-1271 call; zero means DefaultContractCallGas.
	ContractCallGas uint64
	Now             func() time.Time
	Rand            io.Reader
	Logger          *slog.Logger
}

// Service serves the sign-in endpoints and resolves sessions for the read API.
type Service struct {
	cfg      Config
	origins  map[string]*url.URL
	store    *sessionStore
	keyer    *clientKeyer
	nonceLim *limiter
	verLim   *limiter
	// logoutLim bounds logouts per client. It does not draw on global, so logouts cannot starve sign-ins.
	logoutLim *limiter
	global    *limiter
	fails     *failures
	// contractSlots bounds concurrent ERC-1271 calls.
	contractSlots chan struct{}
	cookie        string
	logger        *slog.Logger
}

var originRE = regexp.MustCompile(`^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$`)

// CheckOrigin validates one sign-in origin: scheme://host[:port], https except for localhost.
func CheckOrigin(o string) (*url.URL, error) {
	if !originRE.MatchString(o) {
		return nil, errors.New("sign-in origin must be scheme://host[:port] without a path or wildcard")
	}
	u, err := url.Parse(o)
	if err != nil || u.Host == "" {
		return nil, errors.New("sign-in origin is not a valid URL")
	}
	if u.Scheme == "http" && u.Hostname() != "localhost" {
		return nil, errors.New("sign-in origin must use https except for localhost")
	}
	return u, nil
}

var cookieDomainRE = regexp.MustCompile(`^\.?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)

// CheckCookieDomain validates a cookie domain: empty, or a lowercase DNS name with at least two labels.
func CheckCookieDomain(d string) error {
	if d != "" && !cookieDomainRE.MatchString(d) {
		return errors.New("cookieDomain must be empty or a domain such as .frogfarm.xyz")
	}
	return nil
}

// New returns the sign-in service.
func New(cfg Config) (*Service, error) {
	if cfg.ChainID == 0 {
		return nil, errors.New("auth: chain ID is required")
	}
	if len(cfg.Origins) == 0 {
		return nil, errors.New("auth: at least one sign-in origin is required")
	}
	def := func(p *int, v int) {
		if *p == 0 {
			*p = v
		}
	}
	if cfg.Statement == "" {
		cfg.Statement = DefaultStatement
	}
	if !statementRE.MatchString(cfg.Statement) {
		return nil, errors.New("auth: statement has characters EIP-4361 does not allow")
	}
	if cfg.SessionTTL == 0 {
		cfg.SessionTTL = DefaultSessionTTL
	}
	if cfg.SessionTTL < time.Minute || cfg.SessionTTL > MaxSessionTTL {
		return nil, errors.New("auth: session TTL must be between 1 minute and 24 hours")
	}
	if cfg.NonceTTL == 0 {
		cfg.NonceTTL = DefaultNonceTTL
	}
	if cfg.NonceTTL < 30*time.Second || cfg.NonceTTL > 15*time.Minute {
		return nil, errors.New("auth: nonce TTL must be between 30 seconds and 15 minutes")
	}
	def(&cfg.MaxSessionsPerAddress, DefaultPerAddress)
	def(&cfg.MaxSessions, DefaultMaxSessions)
	def(&cfg.MaxNonces, DefaultMaxNonces)
	def(&cfg.NoncePerMinute, 10)
	def(&cfg.NonceBurst, 10)
	def(&cfg.VerifyPerMinute, 10)
	def(&cfg.VerifyBurst, 5)
	def(&cfg.GlobalPerMinute, 600)
	def(&cfg.GlobalBurst, 120)
	for _, n := range []int{cfg.MaxSessionsPerAddress, cfg.MaxSessions, cfg.MaxNonces, cfg.NoncePerMinute, cfg.NonceBurst,
		cfg.VerifyPerMinute, cfg.VerifyBurst, cfg.GlobalPerMinute, cfg.GlobalBurst} {
		if n < 1 {
			return nil, errors.New("auth: limits must be positive")
		}
	}
	if cfg.ChainTimeout == 0 {
		cfg.ChainTimeout = DefaultChainTimeout
	}
	if cfg.ContractCallGas == 0 {
		cfg.ContractCallGas = DefaultContractCallGas
	}
	if cfg.ContractCallGas < MinContractCallGas || cfg.ContractCallGas > MaxContractCallGas {
		return nil, fmt.Errorf("auth: ERC-1271 call gas must be within [%d, %d]", MinContractCallGas, MaxContractCallGas)
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if err := CheckCookieDomain(cfg.CookieDomain); err != nil {
		return nil, err
	}
	s := &Service{
		cfg: cfg, origins: map[string]*url.URL{},
		store:         newSessionStore(cfg.Rand, cfg.MaxNonces, cfg.MaxSessions, cfg.MaxSessionsPerAddress),
		keyer:         newClientKeyer(cfg.ClientIPHeader),
		nonceLim:      newLimiter(cfg.NoncePerMinute, cfg.NonceBurst, 20000),
		verLim:        newLimiter(cfg.VerifyPerMinute, cfg.VerifyBurst, 20000),
		logoutLim:     newLimiter(cfg.NoncePerMinute, cfg.NonceBurst, 20000),
		global:        newLimiter(cfg.GlobalPerMinute, cfg.GlobalBurst, 1),
		fails:         newFailures(),
		logger:        cfg.Logger,
		contractSlots: make(chan struct{}, MaxContractChecks),
	}
	for _, o := range cfg.Origins {
		u, err := CheckOrigin(o)
		if err != nil {
			return nil, err
		}
		s.origins[o] = u
	}
	s.cookie = CookieName(cfg.ChainID, cfg.CookieDomain)
	return s, nil
}

// CookieName is the session cookie's name. Each chain's indexer has its own name, so two indexers sharing a parent
// cookie domain never overwrite each other's session. A host-only cookie uses the __Host- prefix, which browsers
// accept only with Secure, Path=/, and no Domain.
func CookieName(chainID uint64, cookieDomain string) string {
	prefix := "__Host-"
	if cookieDomain != "" {
		prefix = "__Secure-"
	}
	return prefix + "ff_session_" + strconv.FormatUint(chainID, 10)
}

// AllowedOrigin reports whether origin may make credentialed requests.
func (s *Service) AllowedOrigin(origin string) bool { return s.origins[origin] != nil }

// SessionFrom returns the live session named by the request's cookie.
func (s *Service) SessionFrom(r *http.Request) (Session, bool) {
	c, err := r.Cookie(s.cookie)
	if err != nil {
		return Session{}, false
	}
	return s.store.lookup(c.Value, s.cfg.Now())
}

// RevokeAddress signs an address out everywhere on this indexer.
func (s *Service) RevokeAddress(a common.Address) int { return s.store.revokeAddress(a) }

// ServeHTTP serves the /v1/auth/ endpoints, CORS preflights included. Every answer is Cache-Control: no-store.
func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	hdr := w.Header()
	hdr.Set("Cache-Control", "no-store")
	hdr.Add("Vary", "Origin")
	hdr.Add("Vary", "Cookie")
	origin := r.Header.Get("Origin")
	allowed := origin != "" && s.AllowedOrigin(origin)
	if allowed {
		hdr.Set("Access-Control-Allow-Origin", origin)
		hdr.Set("Access-Control-Allow-Credentials", "true")
	}
	route, method := s.route(r.URL.Path)
	if route == nil {
		writeError(w, http.StatusNotFound, "not-found")
		return
	}
	if r.Method == http.MethodOptions {
		reqMethod := r.Header.Get("Access-Control-Request-Method")
		if !allowed || reqMethod != method {
			writeError(w, http.StatusForbidden, "cors-not-allowed")
			return
		}
		hdr.Set("Access-Control-Allow-Methods", method)
		hdr.Set("Access-Control-Allow-Headers", "Content-Type, "+HeaderAuth+", "+HeaderCSRF)
		hdr.Set("Access-Control-Max-Age", "600")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != method {
		hdr.Set("Allow", method+", OPTIONS")
		writeError(w, http.StatusMethodNotAllowed, "method-not-allowed")
		return
	}
	route(w, r)
}

func (s *Service) route(path string) (http.HandlerFunc, string) {
	switch path {
	case PathNonce:
		return s.nonce, "GET"
	case PathVerify:
		return s.verify, "POST"
	case PathSession:
		return s.session, "GET"
	case PathLogout:
		return s.logout, "POST"
	}
	return nil, ""
}

// limited applies the global bucket, the per-client bucket l, and, for verify, the failed-attempt lockout.
func (s *Service) limited(w http.ResponseWriter, key string, l *limiter, checkLockout bool) bool {
	now := s.cfg.Now()
	if checkLockout {
		if blocked, wait := s.fails.blocked(key, now); blocked {
			tooMany(w, wait)
			return true
		}
	}
	if ok, wait := s.global.allow("all", now); !ok {
		tooMany(w, wait)
		return true
	}
	if ok, wait := l.allow(key, now); !ok {
		tooMany(w, wait)
		return true
	}
	return false
}

func tooMany(w http.ResponseWriter, wait time.Duration) {
	w.Header().Set("Retry-After", strconv.Itoa(retryAfterSeconds(wait)))
	writeError(w, http.StatusTooManyRequests, "rate-limited")
}

// NonceResponse is the body of GET /v1/auth/nonce. The client signs a message with exactly these values.
type NonceResponse struct {
	Nonce   string `json:"nonce"`
	ChainID uint64 `json:"chainId"`
	// IssuedAt and ExpirationTime are the message's Issued At and Expiration Time, from the indexer clock, so a
	// browser with a wrong clock still signs a message the indexer accepts.
	IssuedAt       string `json:"issuedAt"`
	ExpirationTime string `json:"expirationTime"`
	// NonceExpiresAt is when the nonce stops being accepted.
	NonceExpiresAt string `json:"nonceExpiresAt"`
	Statement      string `json:"statement"`
}

func (s *Service) nonce(w http.ResponseWriter, r *http.Request) {
	// Nonces are for the allowlisted pages only, and each is bound to the page that asked for it.
	origin := r.Header.Get("Origin")
	if !s.AllowedOrigin(origin) {
		writeError(w, http.StatusForbidden, "origin-not-allowed")
		return
	}
	if s.limited(w, s.keyer.clientKey(r), s.nonceLim, false) {
		return
	}
	now := s.cfg.Now()
	n, err := s.store.issueNonce(origin, now, s.cfg.NonceTTL)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "busy")
		return
	}
	issued := now.UTC().Truncate(time.Second)
	writeJSON(w, http.StatusOK, NonceResponse{
		Nonce: n, ChainID: s.cfg.ChainID, Statement: s.cfg.Statement,
		IssuedAt:       issued.Format(time.RFC3339),
		ExpirationTime: issued.Add(s.cfg.SessionTTL).Format(time.RFC3339),
		NonceExpiresAt: now.Add(s.cfg.NonceTTL).UTC().Format(time.RFC3339),
	})
}

// SessionResponse is the body of the verify, session, and logout answers.
type SessionResponse struct {
	SignedIn  bool    `json:"signedIn"`
	Address   *string `json:"address,omitempty"`
	ChainID   uint64  `json:"chainId"`
	ExpiresAt *string `json:"expiresAt,omitempty"`
	CSRFToken *string `json:"csrfToken,omitempty"`
}

func (s *Service) sessionBody(sess *Session) SessionResponse {
	out := SessionResponse{ChainID: s.cfg.ChainID}
	if sess != nil {
		a := sess.Address.Hex()
		e := sess.ExpiresAt.UTC().Format(time.RFC3339)
		c := sess.CSRF
		out.SignedIn, out.Address, out.ExpiresAt, out.CSRFToken = true, &a, &e, &c
	}
	return out
}

// verifyRequest is the body of POST /v1/auth/verify.
type verifyRequest struct {
	Message   string `json:"message"`
	Signature string `json:"signature"`
}

// checkStateChanging applies the CSRF rules shared by every POST: an allowlisted Origin and the custom header.
func (s *Service) checkStateChanging(w http.ResponseWriter, r *http.Request) bool {
	if !s.AllowedOrigin(r.Header.Get("Origin")) {
		writeError(w, http.StatusForbidden, "origin-not-allowed")
		return false
	}
	if r.Header.Get(HeaderAuth) != HeaderAuthValue {
		writeError(w, http.StatusForbidden, "csrf-header-missing")
		return false
	}
	return true
}

// verify checks a signed EIP-4361 message and starts a session. The checks run cheapest first; nothing before the
// signature check costs more than a map lookup, and only a message with a fresh nonce reaches an ERC-1271 call.
func (s *Service) verify(w http.ResponseWriter, r *http.Request) {
	// 1. CSRF: Origin allowlist and the custom header.
	if !s.checkStateChanging(w, r) {
		return
	}
	origin := s.origins[r.Header.Get("Origin")]
	// 2. Lockout after repeated failures, the global bucket, the per-client bucket.
	key := s.keyer.clientKey(r)
	if s.limited(w, key, s.verLim, true) {
		return
	}
	fail := func(status int, code string) {
		if d := s.fails.fail(key, s.cfg.Now()); d > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(retryAfterSeconds(d)))
		}
		writeError(w, status, code)
	}
	// 3. Size, content type, strict decoding.
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		fail(http.StatusUnsupportedMediaType, "bad-content-type")
		return
	}
	var req verifyRequest
	if err := decodeStrict(r.Body, maxVerifyBody, &req); err != nil {
		fail(http.StatusBadRequest, "bad-request")
		return
	}
	// 4. Grammar and the cheap field checks.
	m, err := ParseMessage(req.Message)
	if err != nil {
		fail(http.StatusBadRequest, "bad-message")
		return
	}
	sig, err := hexutil.Decode(req.Signature)
	if err != nil || len(sig) == 0 || len(sig) > MaxSignatureBytes {
		fail(http.StatusBadRequest, "bad-signature-encoding")
		return
	}
	now := s.cfg.Now()
	exp, code := s.checkFields(m, origin, now)
	if code != "" {
		fail(http.StatusBadRequest, code)
		return
	}
	// 5. The nonce: issued here, unexpired, and unused. It is spent now, whatever happens next, so a message can be
	// tried once.
	issuedAt, err := s.store.consumeNonce(m.Nonce, r.Header.Get("Origin"), now)
	if err != nil {
		fail(http.StatusBadRequest, "bad-nonce")
		return
	}
	if t, _ := parseTime(m.IssuedAt); t.Before(issuedAt.Truncate(time.Second).Add(-MaxClockSkew)) {
		fail(http.StatusBadRequest, "bad-issued-at")
		return
	}
	// 6. The signature: ecrecover, then ERC-1271 for a contract wallet.
	hash := MessageHash(req.Message)
	if signer, ok := recoverEOA(hash, sig); ok && signer == m.Address {
		err = nil
	} else if s.cfg.Caller == nil {
		err = errBadSignature
	} else {
		select {
		case s.contractSlots <- struct{}{}:
		default:
			writeError(w, http.StatusServiceUnavailable, "busy")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), s.cfg.ChainTimeout)
		err = verifySignature(ctx, s.cfg.Caller, m.Address, hash, sig, s.cfg.ContractCallGas)
		cancel()
		<-s.contractSlots
	}
	switch {
	case errors.Is(err, errChainUnavailable):
		s.logger.Warn("sign-in: ERC-1271 check unavailable")
		writeError(w, http.StatusServiceUnavailable, "signature-check-unavailable")
		return
	case err != nil:
		fail(http.StatusUnauthorized, "bad-signature")
		return
	}
	// 7. The session, within the per-address and global caps.
	expires := now.Add(s.cfg.SessionTTL)
	if exp.Before(expires) {
		expires = exp
	}
	id, sess, err := s.store.create(Session{Address: m.Address, ChainID: m.ChainID, CreatedAt: now, ExpiresAt: expires}, now)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "busy")
		return
	}
	s.fails.succeed(key)
	s.setCookie(w, id, expires, now)
	s.logger.Info("sign-in", "chainId", s.cfg.ChainID)
	writeJSON(w, http.StatusOK, s.sessionBody(&sess))
}

// checkFields binds the message to this indexer and the requesting page: domain and URI from the Origin, the chain,
// the version, the statement, and the timestamps. It returns the message's expiration time.
func (s *Service) checkFields(m Message, origin *url.URL, now time.Time) (time.Time, string) {
	// EIP-4361: a message without a scheme means https.
	scheme := m.Scheme
	if scheme == "" {
		scheme = "https"
	}
	if m.Domain != origin.Host || scheme != origin.Scheme {
		return time.Time{}, "wrong-domain"
	}
	u, err := url.Parse(m.URI)
	if err != nil || u.Scheme != origin.Scheme || u.Host != origin.Host || u.User != nil {
		return time.Time{}, "wrong-uri"
	}
	if m.ChainID != s.cfg.ChainID {
		return time.Time{}, "wrong-chain"
	}
	if m.Statement != s.cfg.Statement {
		return time.Time{}, "wrong-statement"
	}
	if m.RequestID != nil || len(m.Resources) > 0 {
		return time.Time{}, "unsupported-field"
	}
	issued, _ := parseTime(m.IssuedAt)
	if issued.After(now.Add(MaxClockSkew)) {
		return time.Time{}, "bad-issued-at"
	}
	if m.ExpirationTime == "" {
		return time.Time{}, "missing-expiration"
	}
	exp, _ := parseTime(m.ExpirationTime)
	if !exp.After(now) {
		return time.Time{}, "expired"
	}
	if exp.After(issued.Add(s.cfg.SessionTTL + MaxClockSkew)) {
		return time.Time{}, "expiration-too-far"
	}
	if m.NotBefore != "" {
		if nb, _ := parseTime(m.NotBefore); nb.After(now.Add(MaxClockSkew)) {
			return time.Time{}, "not-yet-valid"
		}
	}
	return exp, ""
}

func (s *Service) session(w http.ResponseWriter, r *http.Request) {
	if sess, ok := s.SessionFrom(r); ok {
		writeJSON(w, http.StatusOK, s.sessionBody(&sess))
		return
	}
	writeJSON(w, http.StatusOK, s.sessionBody(nil))
}

// logoutRequest is the optional body of POST /v1/auth/logout. All ends every session of the signed-in address.
type logoutRequest struct {
	All bool `json:"all"`
}

func (s *Service) logout(w http.ResponseWriter, r *http.Request) {
	if !s.checkStateChanging(w, r) {
		return
	}
	if ok, wait := s.logoutLim.allow(s.keyer.clientKey(r), s.cfg.Now()); !ok {
		tooMany(w, wait)
		return
	}
	// Like verify, logout takes only JSON, so no HTML form can reach it. The body is {} or {"all": true}.
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		writeError(w, http.StatusUnsupportedMediaType, "bad-content-type")
		return
	}
	var req logoutRequest
	if err := decodeStrict(r.Body, maxLogoutBody, &req); err != nil {
		writeError(w, http.StatusBadRequest, "bad-request")
		return
	}
	c, err := r.Cookie(s.cookie)
	if err == nil {
		sess, ok := s.store.lookup(c.Value, s.cfg.Now())
		if ok {
			// The CSRF token is only in the session body, so a page that cannot read our answers cannot send it.
			// Compared in constant time, so response timing reveals nothing about the token.
			if got := r.Header.Get(HeaderCSRF); sess.CSRF == "" || subtle.ConstantTimeCompare([]byte(got), []byte(sess.CSRF)) != 1 {
				writeError(w, http.StatusForbidden, "csrf-token-mismatch")
				return
			}
			s.store.revoke(c.Value, req.All, s.cfg.Now())
		}
	}
	s.clearCookie(w)
	writeJSON(w, http.StatusOK, s.sessionBody(nil))
}

func (s *Service) setCookie(w http.ResponseWriter, id string, expires, now time.Time) {
	http.SetCookie(w, &http.Cookie{
		Name: s.cookie, Value: id, Path: "/", Domain: s.cfg.CookieDomain,
		Expires: expires.UTC(), MaxAge: max(1, int(expires.Sub(now).Seconds())),
		HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
	})
}

func (s *Service) clearCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name: s.cookie, Value: "", Path: "/", Domain: s.cfg.CookieDomain, MaxAge: -1,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
	})
}

// decodeStrict reads at most limit bytes of one JSON object with no unknown members and nothing after it.
func decodeStrict(body io.Reader, limit int64, v any) error {
	b, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err != nil {
		return err
	}
	if int64(len(b)) > limit {
		return errors.New("body too large")
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return fmt.Errorf("trailing data")
	}
	return nil
}

func writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
