package config

import (
	"bytes"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/ethereum/go-ethereum/accounts/keystore"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// Operator key environment variables. Set OPERATOR_KEY_FILE, or OPERATOR_KEYSTORE_FILE together with
// OPERATOR_PASSWORD_FILE, never both.
const (
	EnvOperatorKeystoreFile = "OPERATOR_KEYSTORE_FILE"
	EnvOperatorPasswordFile = "OPERATOR_PASSWORD_FILE"
)

// maxKeystoreBytes bounds an encrypted keystore file. A Web3 Secret Storage v3 file is under 1 KiB.
const maxKeystoreBytes = 16 << 10

// OperatorKey says where the operator's private key comes from: a hex key file, or an encrypted Web3 Secret Storage
// (v3) keystore with its password in a separate file. Every file must be a regular file that group and others cannot
// read, such as a 0600 file or a systemd LoadCredential= credential.
type OperatorKey struct {
	KeyFile      string
	KeystoreFile string
	PasswordFile string
}

// OperatorKeyFromEnv reads the operator key variables. It rejects a hex key file combined with a keystore, and a
// keystore without its password file or the reverse.
func OperatorKeyFromEnv(getenv Getenv) (OperatorKey, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	k := OperatorKey{
		KeyFile:      strings.TrimSpace(getenv(EnvOperatorKeyFile)),
		KeystoreFile: strings.TrimSpace(getenv(EnvOperatorKeystoreFile)),
		PasswordFile: strings.TrimSpace(getenv(EnvOperatorPasswordFile)),
	}
	switch {
	case k.KeyFile != "" && (k.KeystoreFile != "" || k.PasswordFile != ""):
		return OperatorKey{}, fmt.Errorf("set either %s or %s with %s, not both", EnvOperatorKeyFile, EnvOperatorKeystoreFile, EnvOperatorPasswordFile)
	case (k.KeystoreFile == "") != (k.PasswordFile == ""):
		return OperatorKey{}, fmt.Errorf("%s and %s must be set together", EnvOperatorKeystoreFile, EnvOperatorPasswordFile)
	}
	return k, nil
}

// IsSet reports whether an operator key is configured.
func (k OperatorKey) IsSet() bool { return k.KeyFile != "" || k.KeystoreFile != "" }

// Source names the variable the key comes from, for messages. It never contains a path or key material.
func (k OperatorKey) Source() string {
	if k.KeystoreFile != "" {
		return EnvOperatorKeystoreFile
	}
	return EnvOperatorKeyFile
}

// Load reads and, for a keystore, decrypts the operator key in memory. Errors name the variable, never the key or
// password.
func (k OperatorKey) Load() (*ecdsa.PrivateKey, error) {
	switch {
	case k.KeyFile != "":
		key, err := ReadKeyFile(k.KeyFile)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", EnvOperatorKeyFile, err)
		}
		return key, nil
	case k.KeystoreFile != "":
		return ReadKeystore(k.KeystoreFile, k.PasswordFile)
	}
	return nil, errors.New("no operator key configured")
}

// ReadKeystore decrypts a Web3 Secret Storage keystore with the password in passwordPath. Both files must pass
// ReadSecretFile's permission rules. The password file's content is the password, without one trailing newline. When
// the keystore names an address, it must match the decrypted key.
func ReadKeystore(keystorePath, passwordPath string) (*ecdsa.PrivateKey, error) {
	blob, err := readSecret(keystorePath, maxKeystoreBytes)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", EnvOperatorKeystoreFile, err)
	}
	pw, err := readSecret(passwordPath, maxSecretFileBytes)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", EnvOperatorPasswordFile, err)
	}
	defer clear(pw)
	pw = bytes.TrimSuffix(pw, []byte("\n"))
	pw = bytes.TrimSuffix(pw, []byte("\r"))
	if len(pw) == 0 {
		return nil, fmt.Errorf("%s: password file is empty", EnvOperatorPasswordFile)
	}
	var meta struct {
		Address string `json:"address"`
	}
	if err := json.Unmarshal(blob, &meta); err != nil {
		return nil, fmt.Errorf("%s: not a JSON keystore", EnvOperatorKeystoreFile)
	}
	key, err := keystore.DecryptKey(blob, string(pw))
	if err != nil {
		// DecryptKey's errors name the failure class (wrong password, unsupported cipher or KDF), never secrets.
		return nil, fmt.Errorf("%s: decrypt keystore: %w", EnvOperatorKeystoreFile, err)
	}
	addr := crypto.PubkeyToAddress(key.PrivateKey.PublicKey)
	if meta.Address != "" {
		a := meta.Address
		if !strings.HasPrefix(a, "0x") {
			a = "0x" + a
		}
		if !common.IsHexAddress(a) || common.HexToAddress(a) != addr {
			return nil, fmt.Errorf("%s: keystore address field does not match its key", EnvOperatorKeystoreFile)
		}
	}
	return key.PrivateKey, nil
}

// readSecret reads a credential file of at most limit bytes without trimming it. It refuses files that are not
// regular or that group or others can read.
func readSecret(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, errors.New("not a regular file")
	}
	if st.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("file mode %o is readable by other users; use 0600", st.Mode().Perm())
	}
	b, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		clear(b)
		return nil, errors.New("secret file too large")
	}
	return b, nil
}
