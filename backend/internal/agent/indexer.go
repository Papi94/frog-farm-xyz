package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// codePattern accepts a read API error code. Anything else is reported as unknown, so no server text passes through.
var codePattern = regexp.MustCompile(`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`)

// maxIndexerBody bounds one read API response.
const maxIndexerBody = 4 << 20

// Indexer reads the pinned public read API. It only sends GET requests and never sends a key or a signature.
type Indexer struct {
	base   string
	client *http.Client
}

// NewIndexer returns a reader for base, a pinned readApiUrl. client may be nil.
func NewIndexer(base string, client *http.Client) *Indexer {
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	return &Indexer{base: strings.TrimRight(base, "/"), client: client}
}

// IndexerError is a non-200 answer. Code is the read API's error code, such as unknown-vault, unknown-grant, or
// not-found for a route the deployed indexer does not serve yet.
type IndexerError struct {
	Status int
	Code   string
}

func (e *IndexerError) Error() string { return fmt.Sprintf("indexer %d %s", e.Status, e.Code) }

// errUnavailable marks a transport failure or an unreadable answer.
var errUnavailable = errors.New("indexer unavailable")

// get decodes GET base+path into out.
func (ix *Indexer) get(ctx context.Context, path string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ix.base+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := ix.client.Do(req)
	if err != nil {
		return errUnavailable
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxIndexerBody+1))
	if err != nil || len(body) > maxIndexerBody {
		return errUnavailable
	}
	if resp.StatusCode != http.StatusOK {
		var e struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(body, &e)
		if !codePattern.MatchString(e.Error) {
			e.Error = "unknown"
		}
		return &IndexerError{Status: resp.StatusCode, Code: e.Error}
	}
	if err := json.Unmarshal(body, out); err != nil {
		return errUnavailable
	}
	return nil
}

// notServed reports whether err means the deployed indexer has no such route yet, as opposed to an unknown vault or
// grant: the mux answers {"error":"not-found"} for any path it does not route.
func notServed(err error) bool {
	var ie *IndexerError
	return errors.As(err, &ie) && ie.Status == http.StatusNotFound && ie.Code == "not-found"
}

func isIndexerCode(err error, code string) bool {
	var ie *IndexerError
	return errors.As(err, &ie) && ie.Code == code
}
