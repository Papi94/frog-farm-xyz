package schemas

import (
	"encoding/json"
	"testing"
)

// settingsSchemas are the Farmhand settings schemas whose fixtures the browser validators reuse.
var settingsSchemas = []string{"trench-digger.v1", "trench-digger.v2", "balancer.v1", "weathervane.v1", "weathervane.v2", "weathervane.v3"}

// TestSettingsSchemaFixtures checks every settings fixture against its schema: valid/ passes, invalid/ fails, and the
// settings in every rules/ case pass the schema, because those cases exercise the cross-field rules only.
func TestSettingsSchemaFixtures(t *testing.T) {
	for _, fh := range settingsSchemas {
		s := compile(t, "farmhands/"+fh+".schema.json")
		dir := "farmhands/" + fh + "/"
		for name, b := range fixtures(t, dir+"valid") {
			if err := schemaValid(s, b); err != nil {
				t.Errorf("%s valid/%s: schema rejected it: %v", fh, name, err)
			}
		}
		for name, b := range fixtures(t, dir+"invalid") {
			if schemaValid(s, b) == nil {
				t.Errorf("%s invalid/%s: schema accepted it", fh, name)
			}
		}
		for name, b := range fixtures(t, dir+"rules") {
			var c struct {
				Settings json.RawMessage `json:"settings"`
			}
			if err := json.Unmarshal(b, &c); err != nil || len(c.Settings) == 0 {
				t.Fatalf("%s rules/%s: no settings: %v", fh, name, err)
			}
			if err := schemaValid(s, c.Settings); err != nil {
				t.Errorf("%s rules/%s: schema rejected the settings: %v", fh, name, err)
			}
		}
	}
}
