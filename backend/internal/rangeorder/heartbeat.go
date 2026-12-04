package rangeorder

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/ethereum/go-ethereum/accounts"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"
)

// Heartbeat is what the keeper publishes after each complete pass. It is signed with the keeper's gas key, so a
// runner on another host can tell a live keeper from a stale or forged file.
type Heartbeat struct {
	SchemaVersion string         `json:"schemaVersion"`
	ChainID       uint64         `json:"chainId"`
	Keeper        common.Address `json:"keeper"`
	IssuedAt      int64          `json:"issuedAt"`
	Block         uint64         `json:"block"`
	Vaults        int            `json:"vaults"`
	Positions     int            `json:"positions"`
	// DryRun is true when the keeper only simulates. A runner treats a dry-run keeper as down (R36): it would not
	// collect anything.
	DryRun bool `json:"dryRun"`
}

// SignedHeartbeat carries the exact heartbeat bytes and an EIP-191 personal-message signature over them.
type SignedHeartbeat struct {
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

// maxHeartbeatBytes bounds a heartbeat read.
const maxHeartbeatBytes = 4 << 10

// SignHeartbeat signs h with key. h.Keeper must be the key's address.
func SignHeartbeat(h Heartbeat, key *ecdsa.PrivateKey) ([]byte, error) {
	if crypto.PubkeyToAddress(key.PublicKey) != h.Keeper {
		return nil, errors.New("heartbeat keeper differs from the signing key")
	}
	h.SchemaVersion = "1"
	payload, err := json.Marshal(h)
	if err != nil {
		return nil, err
	}
	sig, err := crypto.Sign(accounts.TextHash(payload), key)
	if err != nil {
		return nil, errors.New("sign heartbeat failed")
	}
	sig[64] += 27
	return json.Marshal(SignedHeartbeat{Payload: string(payload), Signature: hexutil.Encode(sig)})
}

// VerifyHeartbeat checks the signature, the signer, and the chain, and returns the heartbeat.
func VerifyHeartbeat(b []byte, chainID uint64, keeper common.Address) (Heartbeat, error) {
	var s SignedHeartbeat
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&s); err != nil {
		return Heartbeat{}, errors.New("heartbeat is not a signed heartbeat")
	}
	sig, err := hexutil.Decode(s.Signature)
	if err != nil || len(sig) != 65 || (sig[64] != 27 && sig[64] != 28) {
		return Heartbeat{}, errors.New("heartbeat signature encoding")
	}
	sig = append([]byte(nil), sig...)
	sig[64] -= 27
	pub, err := crypto.SigToPub(accounts.TextHash([]byte(s.Payload)), sig)
	if err != nil {
		return Heartbeat{}, errors.New("heartbeat signature does not recover")
	}
	signer := crypto.PubkeyToAddress(*pub)
	var h Heartbeat
	pd := json.NewDecoder(bytes.NewReader([]byte(s.Payload)))
	pd.DisallowUnknownFields()
	if err := pd.Decode(&h); err != nil || h.SchemaVersion != "1" {
		return Heartbeat{}, errors.New("heartbeat payload")
	}
	if signer != keeper || h.Keeper != keeper {
		return Heartbeat{}, errors.New("heartbeat is not from the configured keeper")
	}
	if h.ChainID != chainID {
		return Heartbeat{}, errors.New("heartbeat is for another chain")
	}
	return h, nil
}

// HeartbeatSource fetches the keeper's latest signed heartbeat bytes.
type HeartbeatSource interface {
	Fetch(ctx context.Context) ([]byte, error)
}

// FileHeartbeat reads the heartbeat from a local file, for a keeper on the same host or a synced file.
type FileHeartbeat struct{ Path string }

// Fetch reads the file.
func (f FileHeartbeat) Fetch(context.Context) ([]byte, error) {
	fh, err := os.Open(f.Path)
	if err != nil {
		return nil, err
	}
	defer fh.Close()
	return io.ReadAll(io.LimitReader(fh, maxHeartbeatBytes))
}

// HTTPHeartbeat fetches the heartbeat from the keeper's health endpoint, an outbound request from the runner.
type HTTPHeartbeat struct {
	URL    string
	Client *http.Client
}

// Fetch GETs the URL without following redirects.
func (h HTTPHeartbeat) Fetch(ctx context.Context) ([]byte, error) {
	c := h.Client
	if c == nil {
		c = &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, h.URL, nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.Do(req)
	if err != nil {
		return nil, errors.New("heartbeat endpoint unreachable")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("heartbeat endpoint status %d", resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, maxHeartbeatBytes))
}

// KeeperAge returns how old the keeper's verified heartbeat is at now, or -1 when there is no usable heartbeat: it
// cannot be read, does not verify, is from a dry-run keeper, or claims a time in the future beyond one minute of
// clock skew.
func KeeperAge(ctx context.Context, src HeartbeatSource, chainID uint64, keeper common.Address, now time.Time) time.Duration {
	if src == nil || keeper == (common.Address{}) {
		return -1
	}
	b, err := src.Fetch(ctx)
	if err != nil {
		return -1
	}
	h, err := VerifyHeartbeat(b, chainID, keeper)
	if err != nil || h.DryRun {
		return -1
	}
	age := now.Sub(time.Unix(h.IssuedAt, 0))
	if age < -time.Minute {
		return -1
	}
	if age < 0 {
		age = 0
	}
	return age
}

// WriteFileAtomic writes b to path with mode 0644 through a temporary file and rename. Heartbeats hold no secrets.
func WriteFileAtomic(path string, b []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".heartbeat-*.tmp")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if err := tmp.Chmod(0o644); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(b); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}
