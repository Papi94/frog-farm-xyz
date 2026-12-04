package auth

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/ethereum/go-ethereum/accounts"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"
)

type buildInput struct {
	Scheme         string `json:"scheme"`
	Domain         string `json:"domain"`
	Address        string `json:"address"`
	Statement      string `json:"statement"`
	URI            string `json:"uri"`
	ChainID        uint64 `json:"chainId"`
	Nonce          string `json:"nonce"`
	IssuedAt       string `json:"issuedAt"`
	ExpirationTime string `json:"expirationTime"`
}

type vectors struct {
	Build []struct {
		Name    string     `json:"name"`
		Input   buildInput `json:"input"`
		Message string     `json:"message"`
	} `json:"build"`
	Signed []struct {
		Name      string `json:"name"`
		Message   string `json:"message"`
		Address   string `json:"address"`
		Signature string `json:"signature"`
	} `json:"signed"`
	EIP []struct {
		Name      string `json:"name"`
		Message   string `json:"message"`
		Scheme    string `json:"scheme"`
		Domain    string `json:"domain"`
		Resources int    `json:"resources"`
	} `json:"eip"`
	Invalid []struct {
		Name    string `json:"name"`
		Message string `json:"message"`
	} `json:"invalid"`
}

func loadVectors(t *testing.T) vectors {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "schemas", "auth", "siwe-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Build) == 0 || len(v.Signed) == 0 || len(v.EIP) == 0 || len(v.Invalid) == 0 {
		t.Fatal("empty vector set")
	}
	return v
}

// vectorKey is the test key behind the signed vectors, derived from a fixed phrase so no key is stored.
func vectorKey(t *testing.T) (*common.Address, func(string) []byte) {
	t.Helper()
	k, err := crypto.ToECDSA(crypto.Keccak256([]byte("frog-farm siwe vector key 1")))
	if err != nil {
		t.Fatal(err)
	}
	a := crypto.PubkeyToAddress(k.PublicKey)
	return &a, func(msg string) []byte {
		sig, err := crypto.Sign(accounts.TextHash([]byte(msg)), k)
		if err != nil {
			t.Fatal(err)
		}
		sig[64] += 27
		return sig
	}
}

func TestBuildVectorsParse(t *testing.T) {
	for _, v := range loadVectors(t).Build {
		m, err := ParseMessage(v.Message)
		if err != nil {
			t.Fatalf("%s: %v", v.Name, err)
		}
		in := v.Input
		if m.Scheme != in.Scheme || m.Domain != in.Domain || m.Address.Hex() != in.Address || m.Statement != in.Statement ||
			m.URI != in.URI || m.ChainID != in.ChainID || m.Nonce != in.Nonce || m.IssuedAt != in.IssuedAt ||
			m.ExpirationTime != in.ExpirationTime || m.Version != "1" || m.NotBefore != "" || m.RequestID != nil || m.Resources != nil {
			t.Errorf("%s: parsed %+v", v.Name, m)
		}
		if m.Statement != DefaultStatement {
			t.Errorf("%s: the vector statement drifted from DefaultStatement", v.Name)
		}
		// Building from the same fields gives the same text.
		built := Message{Scheme: in.Scheme, Domain: in.Domain, Address: common.HexToAddress(in.Address), Statement: in.Statement,
			URI: in.URI, Version: "1", ChainID: in.ChainID, Nonce: in.Nonce, IssuedAt: in.IssuedAt, ExpirationTime: in.ExpirationTime}
		if built.String() != v.Message {
			t.Errorf("%s: built\n%q\nwant\n%q", v.Name, built.String(), v.Message)
		}
	}
}

func TestSignedVectorsRecover(t *testing.T) {
	addr, sign := vectorKey(t)
	for _, v := range loadVectors(t).Signed {
		if addr.Hex() != v.Address {
			t.Fatalf("%s: vector address %s, key gives %s", v.Name, v.Address, addr.Hex())
		}
		if got := hexutil.Encode(sign(v.Message)); got != v.Signature {
			t.Errorf("%s: signature %s, want %s", v.Name, got, v.Signature)
		}
		sig := hexutil.MustDecode(v.Signature)
		if signer, ok := recoverEOA(MessageHash(v.Message), sig); !ok || signer != *addr {
			t.Errorf("%s: recovered %s", v.Name, signer.Hex())
		}
		// v as 0/1 is accepted too; any other v is not.
		sig[64] -= 27
		if signer, ok := recoverEOA(MessageHash(v.Message), sig); !ok || signer != *addr {
			t.Errorf("%s: v=0/1 refused", v.Name)
		}
		sig[64] = 29
		if _, ok := recoverEOA(MessageHash(v.Message), sig); ok {
			t.Errorf("%s: v=29 accepted", v.Name)
		}
	}
}

func TestEIPExamplesParse(t *testing.T) {
	for _, v := range loadVectors(t).EIP {
		m, err := ParseMessage(v.Message)
		if err != nil {
			t.Fatalf("%s: %v", v.Name, err)
		}
		if m.Scheme != v.Scheme || m.Domain != v.Domain || len(m.Resources) != v.Resources || m.String() != v.Message {
			t.Errorf("%s: parsed %+v", v.Name, m)
		}
		if m.Address != common.HexToAddress("0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2") || m.ChainID != 1 || m.Nonce != "32891756" {
			t.Errorf("%s: fields %+v", v.Name, m)
		}
	}
}

func TestInvalidVectorsRefused(t *testing.T) {
	for _, v := range loadVectors(t).Invalid {
		if m, err := ParseMessage(v.Message); err == nil {
			t.Errorf("%s: accepted %+v", v.Name, m)
		}
	}
	long := make([]byte, MaxMessageBytes+1)
	for i := range long {
		long[i] = 'a'
	}
	if _, err := ParseMessage(string(long)); err == nil {
		t.Error("accepted an oversized message")
	}
}

// FuzzParseMessage checks that the parser never panics and that anything it accepts round-trips exactly.
func FuzzParseMessage(f *testing.F) {
	v := vectors{}
	b, _ := os.ReadFile(filepath.Join("..", "..", "..", "..", "schemas", "auth", "siwe-vectors.json"))
	_ = json.Unmarshal(b, &v)
	for _, x := range v.Build {
		f.Add(x.Message)
	}
	for _, x := range v.Invalid {
		f.Add(x.Message)
	}
	f.Fuzz(func(t *testing.T, s string) {
		m, err := ParseMessage(s)
		if err == nil && m.String() != s {
			t.Fatalf("accepted a non-canonical message %q", s)
		}
	})
}
