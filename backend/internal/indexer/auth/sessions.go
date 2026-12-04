package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"sort"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// Session is a signed-in wallet on this indexer's chain.
type Session struct {
	Address   common.Address
	ChainID   uint64
	CreatedAt time.Time
	ExpiresAt time.Time
	// CSRF is the per-session token the client echoes in X-Frogfarm-CSRF on logout. It is served in the session
	// body, never in a cookie.
	CSRF string
}

var (
	errNonceUnknown = errors.New("nonce unknown, used, or expired")
	errFull         = errors.New("too many outstanding nonces or sessions")
)

// nonceEntry is an issued nonce.
type nonceEntry struct {
	origin   string
	issuedAt time.Time
	expires  time.Time
}

// sessionStore keeps nonces and sessions in memory. Nothing is persisted: a restart signs everyone out, which is the
// safe failure. Session IDs are stored only as SHA-256 hashes, so a heap dump does not hold usable cookies.
type sessionStore struct {
	mu          sync.Mutex
	rand        io.Reader
	nonces      map[string]nonceEntry
	maxNonces   int
	sessions    map[[32]byte]*Session
	byAddress   map[common.Address][][32]byte
	maxSessions int
	perAddress  int
}

func newSessionStore(r io.Reader, maxNonces, maxSessions, perAddress int) *sessionStore {
	if r == nil {
		r = rand.Reader
	}
	return &sessionStore{
		rand: r, nonces: map[string]nonceEntry{}, maxNonces: maxNonces,
		sessions: map[[32]byte]*Session{}, byAddress: map[common.Address][][32]byte{},
		maxSessions: maxSessions, perAddress: perAddress,
	}
}

const nonceAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

// randomToken returns n bytes of randomness as base64url without padding.
func (s *sessionStore) randomToken(n int) (string, error) {
	b := make([]byte, n)
	if _, err := io.ReadFull(s.rand, b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// issueNonce returns a fresh 22-character alphanumeric nonce (about 131 bits) valid until now+ttl.
func (s *sessionStore) issueNonce(origin string, now time.Time, ttl time.Duration) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.nonces) >= s.maxNonces {
		for n, e := range s.nonces {
			if !now.Before(e.expires) {
				delete(s.nonces, n)
			}
		}
		if len(s.nonces) >= s.maxNonces {
			return "", errFull
		}
	}
	// Rejection sampling keeps every character uniform over the 62-letter alphabet.
	out := make([]byte, 0, 22)
	buf := make([]byte, 32)
	for len(out) < cap(out) {
		if _, err := io.ReadFull(s.rand, buf); err != nil {
			return "", err
		}
		for _, c := range buf {
			if c < 248 && len(out) < cap(out) {
				out = append(out, nonceAlphabet[int(c)%62])
			}
		}
	}
	n := string(out)
	s.nonces[n] = nonceEntry{origin: origin, issuedAt: now, expires: now.Add(ttl)}
	return n, nil
}

// consumeNonce removes the nonce and reports when it was issued. A nonce is usable once, whatever the outcome of the
// attempt that uses it, and only from the origin it was issued to.
func (s *sessionStore) consumeNonce(n, origin string, now time.Time) (time.Time, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.nonces[n]
	if !ok {
		return time.Time{}, errNonceUnknown
	}
	delete(s.nonces, n)
	if !now.Before(e.expires) || e.origin != origin {
		return time.Time{}, errNonceUnknown
	}
	return e.issuedAt, nil
}

func hashID(id string) [32]byte { return sha256.Sum256([]byte(id)) }

// create stores a session and returns its cookie value. Past the per-address cap, the oldest of that address's
// sessions is revoked.
func (s *sessionStore) create(sess Session, now time.Time) (string, Session, error) {
	id, err := s.randomToken(32)
	if err != nil {
		return "", Session{}, err
	}
	csrf, err := s.randomToken(24)
	if err != nil {
		return "", Session{}, err
	}
	sess.CSRF = csrf
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.sessions) >= s.maxSessions {
		s.pruneLocked(now)
		if len(s.sessions) >= s.maxSessions {
			return "", Session{}, errFull
		}
	}
	ids := s.liveLocked(sess.Address, now)
	for len(ids) >= s.perAddress {
		delete(s.sessions, ids[0])
		ids = ids[1:]
	}
	h := hashID(id)
	stored := sess
	s.sessions[h] = &stored
	s.byAddress[sess.Address] = append(ids, h)
	return id, sess, nil
}

// liveLocked drops the address's expired or revoked sessions and returns the rest, oldest first.
func (s *sessionStore) liveLocked(a common.Address, now time.Time) [][32]byte {
	var live [][32]byte
	for _, h := range s.byAddress[a] {
		if e := s.sessions[h]; e != nil {
			if now.Before(e.ExpiresAt) {
				live = append(live, h)
			} else {
				delete(s.sessions, h)
			}
		}
	}
	sort.SliceStable(live, func(i, j int) bool { return s.sessions[live[i]].CreatedAt.Before(s.sessions[live[j]].CreatedAt) })
	if len(live) == 0 {
		delete(s.byAddress, a)
	} else {
		s.byAddress[a] = live
	}
	return live
}

// lookup returns the live session for a cookie value.
func (s *sessionStore) lookup(id string, now time.Time) (Session, bool) {
	if id == "" {
		return Session{}, false
	}
	h := hashID(id)
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.sessions[h]
	if e == nil {
		return Session{}, false
	}
	if !now.Before(e.ExpiresAt) {
		delete(s.sessions, h)
		return Session{}, false
	}
	return *e, true
}

// revoke removes one session, or with all every session of its address. It returns how many it removed.
func (s *sessionStore) revoke(id string, all bool, now time.Time) int {
	h := hashID(id)
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.sessions[h]
	if e == nil {
		return 0
	}
	if !all {
		delete(s.sessions, h)
		s.liveLocked(e.Address, now)
		return 1
	}
	n := 0
	for _, x := range s.byAddress[e.Address] {
		if s.sessions[x] != nil {
			delete(s.sessions, x)
			n++
		}
	}
	delete(s.byAddress, e.Address)
	return n
}

// RevokeAddress removes every session of an address, for an operator who needs to sign someone out.
func (s *sessionStore) revokeAddress(a common.Address) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, x := range s.byAddress[a] {
		if s.sessions[x] != nil {
			delete(s.sessions, x)
			n++
		}
	}
	delete(s.byAddress, a)
	return n
}

func (s *sessionStore) pruneLocked(now time.Time) {
	for a := range s.byAddress {
		s.liveLocked(a, now)
	}
}

// counts reports the outstanding nonces and live sessions, for tests and status.
func (s *sessionStore) counts() (nonces, sessions int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.nonces), len(s.sessions)
}
