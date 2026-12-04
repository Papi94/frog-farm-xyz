package report

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Every simulation error code a runner can report (vault.SimulationCodes) passes the decision payload schemas and
// rules, v1 and v2, as simulation.errorCode.
func TestSimulationCodesPassPayloadSchemas(t *testing.T) {
	for _, ex := range []string{
		"../../../schemas/examples/reports/decision.v1/valid/swap-simulated.json",
		"../../../schemas/examples/reports/decision.v2/valid/trench-digger-dip-buy.json",
	} {
		raw, err := os.ReadFile(ex)
		if err != nil {
			t.Fatal(err)
		}
		for _, code := range vault.SimulationCodes() {
			var p map[string]any
			if err := json.Unmarshal(raw, &p); err != nil {
				t.Fatal(err)
			}
			p["simulation"] = map[string]any{"ok": false, "errorCode": code}
			b, _ := json.Marshal(p)
			if err := ValidatePayload(KindDecision, b); err != nil {
				t.Errorf("%s with errorCode %s: schema: %v", ex, code, err)
			}
			if err := CheckPayloadRules(KindDecision, b); err != nil {
				t.Errorf("%s with errorCode %s: rules: %v", ex, code, err)
			}
		}
	}
}
