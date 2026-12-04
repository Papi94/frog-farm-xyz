package main

import (
	"bytes"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"strings"

	"github.com/ethereum/go-ethereum/accounts/keystore"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
)

// Keeper key variables: a hex key file, or an encrypted Web3 Secret Storage keystore with its password in a
// separate file. Every file must be a regular 0600 file, as for the farmhand's operator key.
const (
	EnvKeyFile      = "KEEPER_KEY_FILE"
	EnvKeystoreFile = "KEEPER_KEYSTORE_FILE"
	EnvPasswordFile = "KEEPER_PASSWORD_FILE"
	EnvRPCURL       = "RPC_URL"
)

// Config is the keeper's JSON configuration. It holds no secrets.
type Config struct {
	ChainID uint64 `json:"chainId"`
	Vaults  []struct {
		Address    common.Address `json:"address"`
		StartBlock uint64         `json:"startBlock"`
	} `json:"vaults"`
	// MaxFeePerGasWei is the fee ceiling; the keeper never signs above it.
	MaxFeePerGasWei string `json:"maxFeePerGasWei"`
	MaxGas          uint64 `json:"maxGas"`
	// MinBalanceWei withholds the heartbeat when the keeper cannot pay for gas.
	MinBalanceWei string `json:"minBalanceWei"`
	// OPStack reads the L1 data fee from receipts (Base).
	OPStack bool `json:"opStack"`
}

func parseWei(s, name string) (*big.Int, error) {
	v, ok := new(big.Int).SetString(s, 10)
	if !ok || v.Sign() <= 0 {
		return nil, fmt.Errorf("%s must be a positive decimal wei amount", name)
	}
	return v, nil
}

// LoadConfig reads and checks the configuration strictly.
func LoadConfig(path string) (Config, *big.Int, *big.Int, error) {
	var c Config
	b, err := os.ReadFile(path)
	if err != nil {
		return c, nil, nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&c); err != nil {
		return c, nil, nil, fmt.Errorf("keeper config: %w", err)
	}
	if c.ChainID == 0 {
		return c, nil, nil, errors.New("keeper config: chainId is required")
	}
	if len(c.Vaults) == 0 {
		return c, nil, nil, errors.New("keeper config: follow at least one vault")
	}
	seen := map[common.Address]bool{}
	for _, v := range c.Vaults {
		if v.Address == (common.Address{}) || seen[v.Address] {
			return c, nil, nil, errors.New("keeper config: vault addresses must be non-zero and distinct")
		}
		seen[v.Address] = true
	}
	if c.MaxGas == 0 || c.MaxGas > 5_000_000 {
		return c, nil, nil, errors.New("keeper config: maxGas must be within [1, 5000000]")
	}
	fee, err := parseWei(c.MaxFeePerGasWei, "maxFeePerGasWei")
	if err != nil {
		return c, nil, nil, err
	}
	minBal, err := parseWei(c.MinBalanceWei, "minBalanceWei")
	if err != nil {
		return c, nil, nil, err
	}
	return c, fee, minBal, nil
}

// LoadKey reads the keeper's gas-only key from the environment. It returns nil without error when no key is
// configured, which only a dry run accepts.
func LoadKey(getenv func(string) string) (*ecdsa.PrivateKey, error) {
	keyFile := strings.TrimSpace(getenv(EnvKeyFile))
	ksFile := strings.TrimSpace(getenv(EnvKeystoreFile))
	pwFile := strings.TrimSpace(getenv(EnvPasswordFile))
	switch {
	case keyFile != "" && (ksFile != "" || pwFile != ""):
		return nil, fmt.Errorf("set either %s or %s with %s, not both", EnvKeyFile, EnvKeystoreFile, EnvPasswordFile)
	case (ksFile == "") != (pwFile == ""):
		return nil, fmt.Errorf("%s and %s must be set together", EnvKeystoreFile, EnvPasswordFile)
	case keyFile != "":
		k, err := config.ReadKeyFile(keyFile)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", EnvKeyFile, err)
		}
		return k, nil
	case ksFile != "":
		return readKeystore(ksFile, pwFile)
	}
	return nil, nil
}

// readKeystore decrypts a Web3 Secret Storage keystore. Both files follow config.ReadSecretFile's permission rules;
// the password is the file's content with surrounding whitespace trimmed. Errors never include the key or password.
func readKeystore(ksPath, pwPath string) (*ecdsa.PrivateKey, error) {
	blob, err := config.ReadSecretFile(ksPath)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", EnvKeystoreFile, err)
	}
	pw, err := config.ReadSecretFile(pwPath)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", EnvPasswordFile, err)
	}
	defer clear(pw)
	if len(pw) == 0 {
		return nil, fmt.Errorf("%s: password file is empty", EnvPasswordFile)
	}
	var meta struct {
		Address string `json:"address"`
	}
	if err := json.Unmarshal(blob, &meta); err != nil {
		return nil, fmt.Errorf("%s: not a JSON keystore", EnvKeystoreFile)
	}
	key, err := keystore.DecryptKey(blob, string(pw))
	if err != nil {
		return nil, fmt.Errorf("%s: decrypt keystore: %w", EnvKeystoreFile, err)
	}
	addr := crypto.PubkeyToAddress(key.PrivateKey.PublicKey)
	if meta.Address != "" {
		a := meta.Address
		if !strings.HasPrefix(a, "0x") {
			a = "0x" + a
		}
		if !common.IsHexAddress(a) || common.HexToAddress(a) != addr {
			return nil, fmt.Errorf("%s: keystore address field does not match its key", EnvKeystoreFile)
		}
	}
	return key.PrivateKey, nil
}

// CheckListen allows the health endpoint only on loopback or a 100.64.0.0/10 tailnet address, never a wildcard or a
// public interface.
func CheckListen(addr string) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("--listen: %w", err)
	}
	if host == "localhost" {
		return nil
	}
	ip := net.ParseIP(host)
	_, tailnet, _ := net.ParseCIDR("100.64.0.0/10")
	if ip == nil || !(ip.IsLoopback() || tailnet.Contains(ip)) {
		return errors.New("--listen must be a loopback or 100.64.0.0/10 tailnet address")
	}
	return nil
}
