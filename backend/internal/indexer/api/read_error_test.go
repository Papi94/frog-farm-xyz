package api_test

import "testing"

func TestReadErrorSchema(t *testing.T) {
	schema := compileByID(t, "indexer/read-error.v1.schema.json")
	for _, code := range []string{"summary-busy", "summary-too-large", "unknown-vault", "owner-check-unavailable"} {
		t.Run(code, func(t *testing.T) {
			if err := schema.Validate(map[string]any{"error": code}); err != nil {
				t.Fatal(err)
			}
		})
	}
	for _, invalid := range []map[string]any{
		{"error": "unknown-summary-error"},
		{"error": "summary-busy", "message": "Please wait."},
		{},
	} {
		if err := schema.Validate(invalid); err == nil {
			t.Errorf("accepted invalid error body: %v", invalid)
		}
	}
}
