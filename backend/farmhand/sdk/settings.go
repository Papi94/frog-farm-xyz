package sdk

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"reflect"
	"regexp"
	"strings"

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

// VersionedCodec is a SettingsCodec that also reads earlier versions of its schema, so settings an owner signed
// before a new version keep running. Schema is the newest id; Schemas lists every id Decode accepts; SchemaOf names
// the one a document Decode accepted was written for.
type VersionedCodec interface {
	SettingsCodec
	Schemas() []string
	SchemaOf(raw []byte) (string, error)
}

// CodecSchemas lists every schema id the codec reads: Schemas for a VersionedCodec, else Schema alone.
func CodecSchemas(c SettingsCodec) []string {
	if v, ok := c.(VersionedCodec); ok {
		return v.Schemas()
	}
	return []string{c.Schema()}
}

// CodecReads reports whether the codec reads documents of schema id.
func CodecReads(c SettingsCodec, id string) bool {
	if c == nil {
		return false
	}
	for _, s := range CodecSchemas(c) {
		if s == id {
			return true
		}
	}
	return false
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
	schema := codec.Schema()
	if vc, ok := codec.(VersionedCodec); ok {
		if schema, err = vc.SchemaOf(raw); err != nil || !CodecReads(codec, schema) {
			return Settings{}, fmt.Errorf("%s settings: unknown schema version", codec.Schema())
		}
	}
	return Settings{Schema: schema, Hash: "0x" + hex.EncodeToString(crypto.Keccak256(raw)), Raw: append([]byte(nil), raw...), Value: v}, nil
}

var schemaIDPattern = regexp.MustCompile(`^[a-z][a-z0-9-]{0,47}\.v[1-9][0-9]{0,2}$`)

// DecodeStrict decodes one JSON object into v. It rejects documents over MaxSettingsBytes, unknown fields, repeated
// member names at any depth (JSON parsers disagree on which repeated value wins), a byte order mark, trailing data,
// and member names that match a field only case-insensitively: encoding/json would accept "COOLDOWNHOURS" or a Kelvin
// sign for "k", so DecodeStrict requires the exact spelling of each JSON tag. json.RawMessage fields are left for the
// caller to decode, with DecodeStrict again.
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
	if err := checkExactKeys(raw, reflect.TypeOf(v)); err != nil {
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

var rawMessageType = reflect.TypeOf(json.RawMessage(nil))

// checkExactKeys walks the document alongside the target type and requires every member of an object decoded into a
// struct to be exactly one of the struct's JSON names.
func checkExactKeys(raw []byte, t reflect.Type) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var doc any
	if err := dec.Decode(&doc); err != nil {
		return fmt.Errorf("decode: %w", err)
	}
	return exactKeys(doc, t, 0)
}

func exactKeys(v any, t reflect.Type, depth int) error {
	if depth > 32 {
		return errors.New("document nests too deeply")
	}
	for t != nil && t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if t == nil || t == rawMessageType {
		return nil
	}
	switch t.Kind() {
	case reflect.Struct:
		obj, ok := v.(map[string]any)
		if !ok {
			return nil // a type error, which the decoder reports
		}
		fields := jsonFields(t)
		for k, val := range obj {
			ft, ok := fields[k]
			if !ok {
				return errors.New("unknown or misspelled member")
			}
			if err := exactKeys(val, ft, depth+1); err != nil {
				return err
			}
		}
	case reflect.Slice, reflect.Array:
		if arr, ok := v.([]any); ok {
			for _, el := range arr {
				if err := exactKeys(el, t.Elem(), depth+1); err != nil {
					return err
				}
			}
		}
	case reflect.Map:
		if obj, ok := v.(map[string]any); ok {
			for _, val := range obj {
				if err := exactKeys(val, t.Elem(), depth+1); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// jsonFields maps a struct's exact JSON member names to their types, following encoding/json's naming.
func jsonFields(t reflect.Type) map[string]reflect.Type {
	out := map[string]reflect.Type{}
	for i := range t.NumField() {
		f := t.Field(i)
		tag := f.Tag.Get("json")
		if tag == "-" {
			continue
		}
		name, _, _ := strings.Cut(tag, ",")
		if f.Anonymous && name == "" {
			ft := f.Type
			if ft.Kind() == reflect.Pointer {
				ft = ft.Elem()
			}
			if ft.Kind() == reflect.Struct {
				for k, v := range jsonFields(ft) {
					if _, dup := out[k]; !dup {
						out[k] = v
					}
				}
				continue
			}
		}
		if !f.IsExported() {
			continue
		}
		if name == "" {
			name = f.Name
		}
		out[name] = f.Type
	}
	return out
}
