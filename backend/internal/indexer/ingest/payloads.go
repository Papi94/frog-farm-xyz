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

// payloadSchemaFiles maps each kind to its versioned payload schema.
var payloadSchemaFiles = map[string]string{
	report.KindDecision:         "payloads/decision.v1.schema.json",
	report.KindHold:             "payloads/hold.v1.schema.json",
	report.KindExecutionContext: "payloads/execution-context.v1.schema.json",
	// Range-order kinds are stored as Farmhand claims. Like execution-context they name a txHash; readers show them
	// only beside the matching position event from that transaction.
	report.KindOrderPlaced:    "payloads/order-placed.v1.schema.json",
	report.KindOrderFilled:    "payloads/order-filled.v1.schema.json",
	report.KindOrderCancelled: "payloads/order-cancelled.v1.schema.json",
	report.KindFeesCollected:  "payloads/fees-collected.v1.schema.json",
}

// PayloadValidator checks payload bytes against the kind's JSON Schema.
type PayloadValidator struct {
	schemas map[string]*jsonschema.Schema
}

// NewPayloadValidator compiles the embedded payload schemas.
func NewPayloadValidator() (*PayloadValidator, error) {
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	v := &PayloadValidator{schemas: map[string]*jsonschema.Schema{}}
	for kind, file := range payloadSchemaFiles {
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
		v.schemas[kind] = s
	}
	return v, nil
}

// Validate returns payload-invalid when payload does not fit the schema for kind. Callers have already applied the
// byte-level rules (report.CheckPayload), so the payload is one JSON object without repeated member names.
func (v *PayloadValidator) Validate(kind string, payload []byte) error {
	s, ok := v.schemas[kind]
	if !ok {
		return &report.Error{Code: report.CodeMalformed, Detail: "unknown kind"}
	}
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(payload))
	if err != nil {
		return &report.Error{Code: report.CodePayloadInvalid, Detail: "payload is not JSON"}
	}
	if err := s.Validate(inst); err != nil {
		return &report.Error{Code: report.CodePayloadInvalid, Detail: "payload does not match the schema for its kind"}
	}
	return nil
}
