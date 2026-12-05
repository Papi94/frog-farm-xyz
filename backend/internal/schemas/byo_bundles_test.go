package schemas

import (
	"strings"
	"testing"
)

// TestBYOBundleSchemas validates the bundles in schemas/byo/vectors.json against pairing-bundle.v1 and
// proposal-request.v1. Every positive bundle passes. A negative bundle may pass the schema, because most rejections
// (signatures, hashes, operator equals reporter, expiry bounds) need a verifier, except where the schema states the
// rule itself, such as the zero playbookHash.
func TestBYOBundleSchemas(t *testing.T) {
	pairing := compileID(t, "byo/pairing-bundle.v1.schema.json", "")
	proposal := compileID(t, "byo/proposal-request.v1.schema.json", "")
	var doc struct {
		Cases []struct {
			Name   string `json:"name"`
			Vector struct {
				BundleJSON    string `json:"bundleJSON"`
				ExpectedError string `json:"expectedError"`
			} `json:"vector"`
		} `json:"cases"`
	}
	readJSON(t, "byo/vectors.json", &doc)
	cases := doc.Cases
	doc.Cases = nil // Unmarshal would reuse the backing array of cases.
	readJSON(t, "byo/adapter-vectors.json", &doc)
	doc.Cases = append(cases, doc.Cases...)
	checked := 0
	for _, c := range doc.Cases {
		b := c.Vector.BundleJSON
		if b == "" {
			continue
		}
		s := proposal
		if strings.HasPrefix(c.Name, "pairing-") {
			s = pairing
		}
		err := schemaValid(s, []byte(b))
		switch {
		case c.Vector.ExpectedError == "" && err != nil:
			t.Errorf("%s: schema rejected a valid bundle: %v", c.Name, err)
		case c.Vector.ExpectedError == "nonzero-playbook" && err == nil:
			t.Errorf("%s: schema accepted a non-zero playbookHash", c.Name)
		}
		checked++
	}
	if checked < 10 {
		t.Fatalf("checked only %d bundles", checked)
	}
}
