package config

import (
	"strings"
	"testing"
)

// authConfig returns the example config with an auth section spliced in.
func authConfig(t *testing.T, auth, listen string) []byte {
	t.Helper()
	return []byte(`{
  "chainId": 296, "factory": "0x5FbDB2315678afecb367f032d93F642f64180aa3", "dataDir": "./d",
  "ingest": {"listen": "127.0.0.1:8081"},
  "readApi": {"listen": "` + listen + `", "corsOrigins": ["https://frogfarm.xyz", "http://localhost:3000"]}` + auth + `
}`)
}

func TestAuthSectionDefaultsOff(t *testing.T) {
	f, err := Parse(authConfig(t, "", "127.0.0.1:8080"))
	if err != nil || f.Auth != nil {
		t.Fatalf("%v %+v", err, f.Auth)
	}
	f, err = Parse(authConfig(t, `, "auth": {"origins": ["https://frogfarm.xyz"], "gate": []}`, "127.0.0.1:8080"))
	if err != nil {
		t.Fatal(err)
	}
	a := f.Auth
	if len(a.Gate) != 0 || a.SessionTTLSeconds != 86400 || a.MaxSessionsPerAddress != 5 || a.OwnerCacheSeconds != 30 ||
		a.CookieDomain != "" || a.DisableERC1271 {
		t.Fatalf("defaults %+v", a)
	}
	f, err = Parse(authConfig(t, `, "auth": {"origins": ["https://frogfarm.xyz"], "gate": ["reports", "proposals", "agent-config"],
	  "cookieDomain": ".frogfarm.xyz", "clientIpHeader": "CF-Connecting-IP", "sessionTtlSeconds": 3600}`, "0.0.0.0:8080"))
	if err != nil || len(f.Auth.Gate) != 3 {
		t.Fatalf("full section: %v", err)
	}
}

func TestAuthSectionRejects(t *testing.T) {
	for name, c := range map[string][2]string{
		"no origins":             {`"origins": []`, "127.0.0.1:8080"},
		"origin not in CORS":     {`"origins": ["https://other.xyz"]`, "127.0.0.1:8080"},
		"wildcard origin":        {`"origins": ["https://*.frogfarm.xyz"]`, "127.0.0.1:8080"},
		"unknown gate":           {`"origins": ["https://frogfarm.xyz"], "gate": ["everything"]`, "127.0.0.1:8080"},
		"repeated gate":          {`"origins": ["https://frogfarm.xyz"], "gate": ["reports", "reports"]`, "127.0.0.1:8080"},
		"bad cookie domain":      {`"origins": ["https://frogfarm.xyz"], "cookieDomain": "Frogfarm"`, "127.0.0.1:8080"},
		"unknown ip header":      {`"origins": ["https://frogfarm.xyz"], "clientIpHeader": "X-Forwarded-For"`, "127.0.0.1:8080"},
		"ip header, public bind": {`"origins": ["https://frogfarm.xyz"], "clientIpHeader": "CF-Connecting-IP"`, "203.0.113.5:8080"},
		"ttl too long":           {`"origins": ["https://frogfarm.xyz"], "sessionTtlSeconds": 172800`, "127.0.0.1:8080"},
		"owner cache too long":   {`"origins": ["https://frogfarm.xyz"], "ownerCacheSeconds": 3600`, "127.0.0.1:8080"},
		"unknown member":         {`"origins": ["https://frogfarm.xyz"], "bearerTokens": true`, "127.0.0.1:8080"},
	} {
		if _, err := Parse(authConfig(t, `, "auth": {`+c[0]+`}`, c[1])); err == nil {
			t.Errorf("%s: accepted", name)
		} else if !strings.Contains(err.Error(), "auth") && !strings.Contains(err.Error(), "unknown field") {
			t.Errorf("%s: %v", name, err)
		}
	}
}
