package reporter

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"os"
	"path/filepath"
	"sort"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

const (
	maxAuthorizationFileBytes = 1 << 20
	maxAuthorizations         = 256
)

// SignedAuthorization is one operator-signed ReporterAuthorization whose signature has been verified.
type SignedAuthorization struct {
	ChainID       uint64
	Authorization report.Authorization
	// Request is the authorization-request.v1 body, posted unchanged to POST /v1/ingest/authorizations.
	Request report.AuthorizationRequest
}

// ReadAuthorizations reads an authorization file written by `farmhand authorize-reporter`.
func ReadAuthorizations(path string) ([]SignedAuthorization, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxAuthorizationFileBytes+1))
	if err != nil {
		return nil, err
	}
	if len(b) > maxAuthorizationFileBytes {
		return nil, errors.New("authorization file is too large")
	}
	return ParseAuthorizations(b)
}

// ParseAuthorizations decodes an authorization file: a JSON array of authorization-request.v1 objects, at most one per
// grant, all for one chain, vault, and operator. Each element is decoded strictly and its operator signature verified.
func ParseAuthorizations(b []byte) ([]SignedAuthorization, error) {
	t := bytes.TrimSpace(b)
	if len(t) == 0 || t[0] != '[' {
		return nil, errors.New("authorization file must hold a JSON array")
	}
	var raws []json.RawMessage
	if err := json.Unmarshal(t, &raws); err != nil {
		return nil, errors.New("authorization file must hold a JSON array")
	}
	if len(raws) == 0 || len(raws) > maxAuthorizations {
		return nil, fmt.Errorf("authorization file must hold 1 to %d authorizations", maxAuthorizations)
	}
	out := make([]SignedAuthorization, 0, len(raws))
	seen := map[string]bool{}
	for i, raw := range raws {
		req, err := report.DecodeAuthorizationRequest(raw)
		if err != nil {
			return nil, fmt.Errorf("authorization %d: %w", i, err)
		}
		v, err := req.Verify()
		if err != nil {
			return nil, fmt.Errorf("authorization %d: %w", i, err)
		}
		a := v.Authorization
		if i > 0 && (v.ChainID != out[0].ChainID || a.Vault != out[0].Authorization.Vault || a.Operator != out[0].Authorization.Operator) {
			return nil, errors.New("authorization file mixes chains, vaults, or operators")
		}
		if seen[a.GrantID.String()] {
			return nil, fmt.Errorf("authorization file lists grant %s more than once", a.GrantID)
		}
		seen[a.GrantID.String()] = true
		out = append(out, SignedAuthorization{ChainID: v.ChainID, Authorization: a, Request: req})
	}
	return out, nil
}

// EncodeAuthorizations returns the authorization file for auths, sorted by grant ID, one request object per element.
func EncodeAuthorizations(auths []SignedAuthorization) ([]byte, error) {
	sorted := append([]SignedAuthorization(nil), auths...)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].Authorization.GrantID.Cmp(sorted[j].Authorization.GrantID) < 0
	})
	reqs := make([]report.AuthorizationRequest, len(sorted))
	for i, a := range sorted {
		reqs[i] = a.Request
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(reqs); err != nil {
		return nil, err
	}
	// Round trip, so the writer never produces a file the farmhand would refuse.
	if _, err := ParseAuthorizations(buf.Bytes()); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// MarshalRequest encodes an ingest request body without HTML escaping.
func MarshalRequest(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	b := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	if len(b) > report.MaxRequestBytes {
		return nil, errors.New("request exceeds the ingest size limit")
	}
	return b, nil
}

// WriteFileAtomic replaces path with data: it writes a temporary file in the same directory, syncs it, renames it
// over path, and syncs the directory, so a crash leaves either the old or the new content, never a partial file.
func WriteFileAtomic(path string, data []byte, perm os.FileMode) (err error) {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer func() {
		if err != nil {
			_ = os.Remove(tmp)
		}
	}()
	if err = f.Chmod(perm); err != nil {
		f.Close()
		return err
	}
	if _, err = f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err = f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	if err = os.Rename(tmp, path); err != nil {
		return err
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func grantKey(g *big.Int) string { return g.String() }
