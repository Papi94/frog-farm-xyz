package ingest

import (
	"bytes"
	"embed"
	"fmt"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// payloadFS holds copies of schemas/reports/payloads/*.schema.json. go:embed cannot reach outside the module, so
// TestEmbeddedPayloadSchemasMatchSpec fails when a copy differs from the specification. Refresh them with
//
//	cp ../schemas/reports/payloads/*.schema.json internal/indexer/ingest/payloads/
//
//go:embed payloads/*.schema.json
var payloadFS embed.FS

// payloadSchemaFiles maps each kind and payload schemaVersion to its payload schema.
var payloadSchemaFiles = map[payloadKey]string{
	{report.KindDecision, report.PayloadV1}:         "payloads/decision.v1.schema.json",
	{report.KindHold, report.PayloadV1}:             "payloads/hold.v1.schema.json",
	{report.KindExecutionContext, report.PayloadV1}: "payloads/execution-context.v1.schema.json",
	{report.KindDecision, report.PayloadV2}:         "payloads/decision.v2.schema.json",
	{report.KindHold, report.PayloadV2}:             "payloads/hold.v2.schema.json",
	{report.KindExecutionContext, report.PayloadV2}: "payloads/execution-context.v2.schema.json",
}

// payloadKey is a report kind and the payload's schemaVersion.
type payloadKey struct{ kind, version string }

// PayloadValidator checks payload bytes against the JSON Schema for the report's kind and the payload's
// schemaVersion, then applies report.CheckPayloadRules.
type PayloadValidator struct {
	schemas map[payloadKey]*jsonschema.Schema
}

// NewPayloadValidator compiles the embedded payload schemas.
func NewPayloadValidator() (*PayloadValidator, error) {
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	v := &PayloadValidator{schemas: map[payloadKey]*jsonschema.Schema{}}
	for key, file := range payloadSchemaFiles {
		b, err := payloadFS.ReadFile(file)
		if err != nil {
			return nil, err
		}
		doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
		if err != nil {
			return nil, fmt.Errorf("payload schema %s: %w", file, err)
		}
		url := "embedded:///" + file
		if err := c.AddResource(url, doc); err != nil {
			return nil, fmt.Errorf("payload schema %s: %w", file, err)
		}
		s, err := c.Compile(url)
		if err != nil {
			return nil, fmt.Errorf("payload schema %s: %w", file, err)
		}
		v.schemas[key] = s
	}
	return v, nil
}

// Validate dispatches on (kind, payload schemaVersion): an unknown kind is malformed; a schemaVersion other than "1"
// or "2" is payload-invalid. The payload must fit that schema, and a v2 payload must also pass
// report.CheckPayloadRules: unique field keys, reasons[0].code == reasonCode in holds, x- codes only from the external
// provider, and every other code in the catalog. Callers have already applied the byte-level rules
// (report.CheckPayload), so the payload is one JSON object without repeated member names.
func (v *PayloadValidator) Validate(kind string, payload []byte) error {
	if !report.ValidKind(kind) {
		return &report.Error{Code: report.CodeMalformed, Detail: "unknown kind"}
	}
	version, err := report.PayloadVersion(payload)
	if err != nil {
		return err
	}
	s, ok := v.schemas[payloadKey{kind, version}]
	if !ok {
		return &report.Error{Code: report.CodePayloadInvalid, Detail: "no payload schema for this kind and version"}
	}
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(payload))
	if err != nil {
		return &report.Error{Code: report.CodePayloadInvalid, Detail: "payload is not JSON"}
	}
	if err := s.Validate(inst); err != nil {
		return &report.Error{Code: report.CodePayloadInvalid, Detail: "payload does not match the schema for its kind and version"}
	}
	return report.CheckPayloadRules(kind, payload)
}
