package exec

import (
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/accounts/keystore"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
)

func TestKeystoreSignerSigns(t *testing.T) {
	const pw = "throwaway keystore password"
	acc, err := keystore.StoreKey(t.TempDir(), pw, keystore.LightScryptN, keystore.LightScryptP)
	if err != nil {
		t.Fatal(err)
	}
	pwFile := filepath.Join(t.TempDir(), "pw")
	if err := os.WriteFile(pwFile, []byte(pw+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := LoadOperatorSigner(config.OperatorKey{KeystoreFile: acc.URL.Path, PasswordFile: pwFile}, big.NewInt(296))
	if err != nil {
		t.Fatal(err)
	}
	if s.Address() != acc.Address {
		t.Fatalf("address %s, want %s", s.Address(), acc.Address)
	}
	tx, err := s.SignTx(types.NewTx(&types.LegacyTx{Nonce: 1, GasPrice: big.NewInt(1_820_000_000_000), Gas: 300_000, To: &vaultAddr, Value: new(big.Int)}))
	if err != nil {
		t.Fatal(err)
	}
	if from, err := types.Sender(types.LatestSignerForChainID(big.NewInt(296)), tx); err != nil || from != acc.Address || tx.ChainId().Int64() != 296 {
		t.Fatalf("sender %s chain %s %v", from, tx.ChainId(), err)
	}
	blob, _ := os.ReadFile(acc.URL.Path)
	k, _ := keystore.DecryptKey(blob, pw)
	priv := fmt.Sprintf("%x", crypto.FromECDSA(k.PrivateKey))
	for _, out := range []string{fmt.Sprint(s), fmt.Sprintf("%+v", s), fmt.Sprintf("%#v", s)} {
		if strings.Contains(out, priv) || strings.Contains(out, pw) {
			t.Fatal("formatted signer leaks key material")
		}
	}
	if _, err := LoadOperatorSigner(config.OperatorKey{}, big.NewInt(296)); err == nil {
		t.Fatal("unset operator key loaded")
	}
}
