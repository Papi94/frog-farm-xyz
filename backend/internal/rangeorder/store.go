package rangeorder

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// StoreData is the runner's local range-order state. It only supplements the chain: Rebuild re-derives every open
// order from vault events and position reads, and the chain wins on any disagreement.
type StoreData struct {
	SchemaVersion int               `json:"schemaVersion"`
	Orders        map[string]*Order `json:"orders"`
	Gas           GasLedger         `json:"gas"`
	// Reposts counts placements per side and lean episode.
	Reposts map[string]int `json:"reposts,omitempty"`
	// LastCancel is the time of each side's last R33 cancel, keyed by side name.
	LastCancel  map[string]time.Time `json:"lastCancel,omitempty"`
	SLABreaches int                  `json:"slaBreaches,omitempty"`
}

const storeSchemaVersion = 1

func newStoreData() StoreData {
	return StoreData{SchemaVersion: storeSchemaVersion, Orders: map[string]*Order{}, Reposts: map[string]int{},
		LastCancel: map[string]time.Time{}, Gas: GasLedger{SpentE6: new(big.Int)}}
}

func (d *StoreData) normalize() {
	if d.Orders == nil {
		d.Orders = map[string]*Order{}
	}
	if d.Reposts == nil {
		d.Reposts = map[string]int{}
	}
	if d.LastCancel == nil {
		d.LastCancel = map[string]time.Time{}
	}
	if d.Gas.SpentE6 == nil {
		d.Gas.SpentE6 = new(big.Int)
	}
}

// Store persists StoreData.
type Store interface {
	Load() (StoreData, error)
	Save(StoreData) error
}

// MemStore keeps state in memory, for tests and dry runs.
type MemStore struct {
	mu   sync.Mutex
	data []byte
}

// Load returns the last saved state, or empty state.
func (m *MemStore) Load() (StoreData, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	d := newStoreData()
	if m.data == nil {
		return d, nil
	}
	if err := json.Unmarshal(m.data, &d); err != nil {
		return d, err
	}
	d.normalize()
	return d, nil
}

// Save stores a deep copy.
func (m *MemStore) Save(d StoreData) error {
	b, err := json.Marshal(d)
	if err != nil {
		return err
	}
	m.mu.Lock()
	m.data = b
	m.mu.Unlock()
	return nil
}

// Reset forgets everything, as if the state file were deleted.
func (m *MemStore) Reset() {
	m.mu.Lock()
	m.data = nil
	m.mu.Unlock()
}

// FileStore keeps state in a 0600 JSON file next to the audit log, written atomically: temporary file, fsync,
// rename, directory fsync. One process owns the file.
type FileStore struct {
	Path string
}

// maxStoreBytes bounds the state file.
const maxStoreBytes = 4 << 20

// Load reads the file. A missing file is empty state; an unreadable one is an error, never a silent reset.
func (f FileStore) Load() (StoreData, error) {
	d := newStoreData()
	b, err := os.ReadFile(f.Path)
	if errors.Is(err, os.ErrNotExist) {
		return d, nil
	}
	if err != nil {
		return d, err
	}
	if len(b) > maxStoreBytes {
		return d, errors.New("range-order state file too large")
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&d); err != nil {
		return d, fmt.Errorf("range-order state file: %w", err)
	}
	if d.SchemaVersion != storeSchemaVersion {
		return d, fmt.Errorf("range-order state file: schemaVersion %d, want %d", d.SchemaVersion, storeSchemaVersion)
	}
	d.normalize()
	return d, nil
}

// Save writes the file atomically.
func (f FileStore) Save(d StoreData) error {
	b, err := json.MarshalIndent(d, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(f.Path)
	tmp, err := os.CreateTemp(dir, ".range-orders-*.tmp")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if err := tmp.Chmod(0o600); err != nil {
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
	if err := os.Rename(name, f.Path); err != nil {
		return err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		d.Close()
	}
	return nil
}

// GasLedger tracks gas spent from receipts per UTC day, in USD scaled by 1e6.
type GasLedger struct {
	Day     string   `json:"day"`
	SpentE6 *big.Int `json:"spentE6"`
}

func utcDay(t time.Time) string { return t.UTC().Format("2006-01-02") }

// Add records a cost at time now.
func (g *GasLedger) Add(now time.Time, usdE6 *big.Int) {
	if usdE6 == nil || usdE6.Sign() <= 0 {
		return
	}
	if g.Day != utcDay(now) || g.SpentE6 == nil {
		g.Day, g.SpentE6 = utcDay(now), new(big.Int)
	}
	g.SpentE6 = new(big.Int).Add(g.SpentE6, usdE6)
}

// SpentToday returns today's spend.
func (g GasLedger) SpentToday(now time.Time) *big.Int {
	if g.Day != utcDay(now) || g.SpentE6 == nil {
		return new(big.Int)
	}
	return new(big.Int).Set(g.SpentE6)
}
