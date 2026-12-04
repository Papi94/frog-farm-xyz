package sdk

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"

	"github.com/ethereum/go-ethereum/crypto"
)

// MaxSettingsBytes bounds a settings document. The on-chain FFS1 suffix carries the same bytes.
const MaxSettingsBytes = 8 << 10

// Settings is the owner's settings document for the Farmhand: the routine it follows inside the permit. Settings can
// only make a Farmhand do less than its permit allows; the engine enforces the permit whatever the settings say.
type Settings struct {
	// Schema is the settings schema id, such as "trench-digger.v1".
	Schema string `json:"schema"`
	// Hash is the keccak256 of Raw as 0x hex. It goes into the audit record so a tick names the settings it ran.
	Hash string `json:"hash"`
	// Raw is the exact settings bytes.
	Raw []byte `json:"-"`
	// Value is the codec's decoded value. Treat it as read-only.
	Value any `json:"-"`
}

// SettingsCodec decodes one settings schema. Decode must be strict: it rejects unknown fields, missing required
// fields, out-of-range values, and anything the schema rejects, and it returns a value of one concrete type.
type SettingsCodec interface {
	// Schema is the schema id, such as "trench-digger.v1". It matches schemas/farmhands/<id>.schema.json.
	Schema() string
	Decode(raw []byte) (any, error)
}

// CodecFunc adapts a decode function to SettingsCodec.
func CodecFunc[T any](schema string, decode func(raw []byte) (T, error)) SettingsCodec {
	return codecFunc[T]{schema: schema, decode: decode}
}

type codecFunc[T any] struct {
	schema string
	decode func([]byte) (T, error)
}

func (c codecFunc[T]) Schema() string { return c.schema }
func (c codecFunc[T]) Decode(raw []byte) (any, error) {
	v, err := c.decode(raw)
	if err != nil {
		return nil, err
	}
	return v, nil
}

// SettingsAs returns the snapshot's settings value as T.
func SettingsAs[T any](s Snapshot) (T, bool) {
	v, ok := s.Settings.Value.(T)
	return v, ok
}

// LoadSettings decodes raw with codec and returns Settings with its hash.
func LoadSettings(codec SettingsCodec, raw []byte) (Settings, error) {
	if codec == nil {
		return Settings{}, errors.New("no settings codec")
	}
	if len(raw) > MaxSettingsBytes {
		return Settings{}, fmt.Errorf("settings exceed %d bytes", MaxSettingsBytes)
	}
	v, err := codec.Decode(raw)
	if err != nil {
		return Settings{}, fmt.Errorf("%s settings: %w", codec.Schema(), err)
	}
	return Settings{Schema: codec.Schema(), Hash: "0x" + hex.EncodeToString(crypto.Keccak256(raw)), Raw: append([]byte(nil), raw...), Value: v}, nil
}

var schemaIDPattern = regexp.MustCompile(`^[a-z][a-z0-9-]{0,47}\.v[1-9][0-9]{0,2}$`)

// DecodeStrict decodes one JSON object into v. It rejects documents over MaxSettingsBytes, unknown fields, repeated
// member names at any depth (JSON parsers disagree on which repeated value wins), a byte order mark, and trailing data.
func DecodeStrict(raw []byte, v any) error {
	if len(raw) > MaxSettingsBytes {
		return fmt.Errorf("document exceeds %d bytes", MaxSettingsBytes)
	}
	if bytes.HasPrefix(raw, []byte("\xef\xbb\xbf")) {
		return errors.New("document starts with a byte order mark")
	}
	if err := checkDuplicateKeys(raw); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("decode: %w", err)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return errors.New("decode: trailing data")
	}
	return nil
}

func checkDuplicateKeys(raw []byte) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var walk func(depth int) error
	walk = func(depth int) error {
		if depth > 32 {
			return errors.New("document nests too deeply")
		}
		tok, err := dec.Token()
		if err != nil {
			return fmt.Errorf("decode: %w", err)
		}
		d, ok := tok.(json.Delim)
		if !ok {
			return nil
		}
		switch d {
		case '{':
			seen := map[string]bool{}
			for dec.More() {
				k, err := dec.Token()
				if err != nil {
					return fmt.Errorf("decode: %w", err)
				}
				key, _ := k.(string)
				if seen[key] {
					return fmt.Errorf("repeated member %q", key)
				}
				seen[key] = true
				if err := walk(depth + 1); err != nil {
					return err
				}
			}
		case '[':
			for dec.More() {
				if err := walk(depth + 1); err != nil {
					return err
				}
			}
		}
		_, err = dec.Token() // closing delimiter
		if err != nil {
			return fmt.Errorf("decode: %w", err)
		}
		return nil
	}
	return walk(0)
}
