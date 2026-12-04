package agent

import (
	"crypto/ecdsa"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
)

// Reporter key environment variables. The reporter signs reports only and holds no funds. Set REPORTER_KEY_FILE, or
// REPORTER_KEYSTORE_FILE together with REPORTER_PASSWORD_FILE, never both. The files follow the operator key rules in
// internal/config: regular files that group and others cannot read.
const (
	EnvReporterKeyFile      = config.EnvReporterKeyFile
	EnvReporterKeystoreFile = "REPORTER_KEYSTORE_FILE"
	EnvReporterPasswordFile = "REPORTER_PASSWORD_FILE"
)

// Keys holds the agent's own keys, loaded from files named by environment variables only. No tool argument and no
// flag carries a key, a password, or a key path. A nil key is not configured.
type Keys struct {
	operator *ecdsa.PrivateKey
	reporter *ecdsa.PrivateKey
}

// NewKeys wraps keys already in memory, for tests and embedding. Either may be nil.
func NewKeys(operator, reporter *ecdsa.PrivateKey) Keys {
	return Keys{operator: operator, reporter: reporter}
}

// Operator returns the operator address, or nil when no operator key is configured.
func (k Keys) Operator() *common.Address { return address(k.operator) }

// Reporter returns the reporter address, or nil when no reporter key is configured.
func (k Keys) Reporter() *common.Address { return address(k.reporter) }

// OperatorKey returns the operator key for signing in this process. It never leaves the process.
func (k Keys) OperatorKey() *ecdsa.PrivateKey { return k.operator }

// ReporterKey returns the reporter key for signing in this process. It never leaves the process.
func (k Keys) ReporterKey() *ecdsa.PrivateKey { return k.reporter }

// String keeps a Keys value from printing key material.
func (k Keys) String() string {
	return fmt.Sprintf("Keys(operator=%t, reporter=%t)", k.operator != nil, k.reporter != nil)
}

// GoString keeps %#v from printing key material.
func (k Keys) GoString() string { return k.String() }

func address(k *ecdsa.PrivateKey) *common.Address {
	if k == nil {
		return nil
	}
	a := crypto.PubkeyToAddress(k.PublicKey)
	return &a
}

// LoadKeys reads the operator and reporter keys named by the environment. With no key variables set it returns empty
// Keys: the agent runs key-free and the key tools answer signer-not-configured. The operator and reporter must be
// different keys. Errors name variables, never paths or key material.
func LoadKeys(getenv func(string) string) (Keys, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	var k Keys
	opKey, err := config.OperatorKeyFromEnv(getenv)
	if err != nil {
		return Keys{}, err
	}
	if opKey.IsSet() {
		if k.operator, err = opKey.Load(); err != nil {
			return Keys{}, err
		}
	}
	if k.reporter, err = loadReporter(getenv); err != nil {
		return Keys{}, err
	}
	if k.operator != nil && k.reporter != nil && *k.Operator() == *k.Reporter() {
		return Keys{}, errors.New("the reporter key must not be the operator key: use two separate keys")
	}
	return k, nil
}

func loadReporter(getenv func(string) string) (*ecdsa.PrivateKey, error) {
	keyFile := strings.TrimSpace(getenv(EnvReporterKeyFile))
	keystore := strings.TrimSpace(getenv(EnvReporterKeystoreFile))
	password := strings.TrimSpace(getenv(EnvReporterPasswordFile))
	switch {
	case keyFile != "" && (keystore != "" || password != ""):
		return nil, fmt.Errorf("set either %s or %s with %s, not both", EnvReporterKeyFile, EnvReporterKeystoreFile, EnvReporterPasswordFile)
	case (keystore == "") != (password == ""):
		return nil, fmt.Errorf("%s and %s must be set together", EnvReporterKeystoreFile, EnvReporterPasswordFile)
	case keyFile != "":
		key, err := config.ReadKeyFile(keyFile)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", EnvReporterKeyFile, err)
		}
		return key, nil
	case keystore != "":
		// ReadKeystore's errors name the operator variables; say which key this is.
		key, err := config.ReadKeystore(keystore, password)
		if err != nil {
			return nil, fmt.Errorf("reporter keystore (%s, %s): %w", EnvReporterKeystoreFile, EnvReporterPasswordFile, err)
		}
		return key, nil
	}
	return nil, nil
}
