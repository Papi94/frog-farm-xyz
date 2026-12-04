package main

import (
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
)

// The fleet refuses bad bounds and incomplete configuration before it dials the RPC or reads a key.
func TestFleetFlags(t *testing.T) {
	t.Setenv(config.EnvChainConfig, "")
	t.Setenv(config.EnvIndexerURL, "")
	t.Setenv(config.EnvStateDir, "")
	state := t.TempDir()
	cases := []struct {
		args []string
		want string
	}{
		{[]string{"--interval", "10s"}, "--interval"},
		{[]string{"--interval", "1m", "--tick-window", "2m"}, "--tick-window"},
		{[]string{"--max-vaults", "0"}, "--max-vaults"},
		{[]string{"stray"}, "unexpected argument"},
		{[]string{"--indexer-url", "https://i.example", "--state-dir", state}, "--chain-config"},
		{[]string{"--chain-config", "../../config/hedera-testnet.json", "--state-dir", state}, "--indexer-url"},
		{[]string{"--chain-config", "../../config/hedera-testnet.json", "--indexer-url", "https://i.example"}, "--state-dir"},
		// hedera-testnet.json's receipt timeout (120s) and provider timeout (20s) leave no room in a 1-minute window.
		{[]string{"--chain-config", "../../config/hedera-testnet.json", "--indexer-url", "https://i.example", "--state-dir", state,
			"--interval", "1m"}, "per-vault reserve"},
	}
	for _, c := range cases {
		err := runFleet(c.args)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%v: got %v, want %q", c.args, err, c.want)
		}
	}
}
