package config

import "testing"

func TestCheckRPCURL(t *testing.T) {
	for _, ok := range []string{
		"https://base-rpc.publicnode.com",
		"wss://example.org/ws",
		"http://127.0.0.1:8545",
		"http://localhost:8545",
		"ws://[::1]:8546",
	} {
		if err := checkRPCURL(ok); err != nil {
			t.Errorf("%s: unexpected error %v", ok, err)
		}
	}
	for _, bad := range []string{
		"http://rpc.example.org",
		"ws://10.0.0.5:8546",
		"ftp://example.org",
		"base-rpc.publicnode.com",
		"https://",
	} {
		if err := checkRPCURL(bad); err == nil {
			t.Errorf("%s: expected an error", bad)
		}
	}
}
