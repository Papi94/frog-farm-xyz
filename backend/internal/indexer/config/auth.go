package config

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/auth"
)

// Auth configures "Sign in with your wallet" on the read listener (design.md). It is off unless the section is
// present. With the section and an empty gate, the sign-in endpoints work and every read stays public; each gate name
// then makes its routes owner-only (api.GateNames).
type Auth struct {
	// Origins are the exact web origins allowed to sign in, such as https://frogfarm.xyz. Each must also be listed in
	// readApi.corsOrigins.
	Origins []string `json:"origins"`
	// Gate lists the owner-only data groups: "reports", "proposals", "agent-config". Empty (the default) gates
	// nothing.
	Gate []string `json:"gate"`
	// CookieDomain is empty for a host-only cookie on the indexer's hostname (recommended), or a parent domain such
	// as .frogfarm.xyz.
	CookieDomain string `json:"cookieDomain,omitempty"`
	// ClientIPHeader is "CF-Connecting-IP" when the read listener is reachable only through a Cloudflare Tunnel, so
	// per-client limits key on the visitor rather than the tunnel. A public readApi.listen is refused with it.
	ClientIPHeader string `json:"clientIpHeader,omitempty"`
	// SessionTTLSeconds defaults to and is at most 86400.
	SessionTTLSeconds int `json:"sessionTtlSeconds,omitempty"`
	// MaxSessionsPerAddress defaults to 5.
	MaxSessionsPerAddress int `json:"maxSessionsPerAddress,omitempty"`
	// OwnerCacheSeconds is how long an owner() read is reused; default 30, at most 300.
	OwnerCacheSeconds int `json:"ownerCacheSeconds,omitempty"`
	// DisableERC1271 accepts only EOA signatures.
	DisableERC1271 bool `json:"disableErc1271,omitempty"`
}

// ClientIPHeaders are the accepted clientIpHeader values.
var ClientIPHeaders = []string{"CF-Connecting-IP"}

// SessionTTL returns the configured session lifetime.
func (a Auth) SessionTTL() time.Duration { return time.Duration(a.SessionTTLSeconds) * time.Second }

// OwnerTTL returns the configured owner cache lifetime.
func (a Auth) OwnerTTL() time.Duration { return time.Duration(a.OwnerCacheSeconds) * time.Second }

func (a *Auth) applyDefaults() {
	if a == nil {
		return
	}
	if a.SessionTTLSeconds == 0 {
		a.SessionTTLSeconds = int(auth.DefaultSessionTTL / time.Second)
	}
	if a.MaxSessionsPerAddress == 0 {
		a.MaxSessionsPerAddress = auth.DefaultPerAddress
	}
	if a.OwnerCacheSeconds == 0 {
		a.OwnerCacheSeconds = int(auth.DefaultOwnerTTL / time.Second)
	}
}

// validateAuth checks the auth section against the rest of the file. Without the section it accepts anything.
func (f File) validateAuth() error {
	a := f.Auth
	if a == nil {
		return nil
	}
	if len(a.Origins) == 0 || len(a.Origins) > 8 {
		return errors.New("auth.origins must list 1 to 8 origins")
	}
	for _, o := range a.Origins {
		if _, err := auth.CheckOrigin(o); err != nil {
			return fmt.Errorf("auth.origins: %w", err)
		}
		if !slices.Contains(f.ReadAPI.CORSOrigins, o) {
			return fmt.Errorf("auth.origins: %s must also be in readApi.corsOrigins", o)
		}
	}
	seen := map[string]bool{}
	for _, g := range a.Gate {
		if !api.ValidGate(g) || seen[g] {
			return fmt.Errorf("auth.gate: %q is unknown or repeated; use %v", g, api.GateNames())
		}
		seen[g] = true
	}
	if err := auth.CheckCookieDomain(a.CookieDomain); err != nil {
		return fmt.Errorf("auth.%w", err)
	}
	if a.ClientIPHeader != "" {
		if !slices.Contains(ClientIPHeaders, a.ClientIPHeader) {
			return fmt.Errorf("auth.clientIpHeader must be empty or one of %v", ClientIPHeaders)
		}
		// A client-IP header is trustworthy only when nothing but the proxy can reach the listener: a loopback or
		// private address, or the container wildcard whose port is published on the host loopback only (DEPLOY.md).
		// A public address or a hostname is refused.
		host, _, _ := net.SplitHostPort(f.ReadAPI.Listen)
		ip, err := netip.ParseAddr(host)
		if host == "" {
			ip, err = netip.IPv4Unspecified(), nil
		}
		ip = ip.Unmap()
		if err != nil || !(ip.IsLoopback() || ip.IsPrivate() || ip.IsUnspecified() || tailnetV4.Contains(ip)) {
			return errors.New("auth.clientIpHeader needs readApi.listen on a loopback, private, or container address reachable only through the tunnel")
		}
	}
	if a.SessionTTLSeconds < 60 || a.SessionTTLSeconds > int(auth.MaxSessionTTL/time.Second) {
		return errors.New("auth.sessionTtlSeconds must be within [60, 86400]")
	}
	if a.MaxSessionsPerAddress < 1 || a.MaxSessionsPerAddress > 50 {
		return errors.New("auth.maxSessionsPerAddress must be within [1, 50]")
	}
	if a.OwnerCacheSeconds < 1 || a.OwnerCacheSeconds > 300 {
		return errors.New("auth.ownerCacheSeconds must be within [1, 300]")
	}
	return nil
}
