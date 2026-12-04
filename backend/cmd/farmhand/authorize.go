package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/big"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/params"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
)

const authorizeUsage = `Usage: farmhand authorize-reporter [flags]

Signs a ReporterAuthorization for each grant with the operator key (OPERATOR_KEY_FILE) and writes the
authorization file the farmhand reads from REPORTER_AUTHORIZATION_FILE. With --revoke it signs revocations
(zero-address reporter, expiresAt 0) with a higher nonce instead. With --submit it also posts each new
authorization to INDEXER_INGEST_URL.

Flags:
`

// authorizeReporter implements `farmhand authorize-reporter`. It never reads the reporter's private key except to
// derive its address when --reporter is omitted, and it never prints key material.
func authorizeReporter(args []string, getenv config.Getenv, stdout, stderr io.Writer, now func() time.Time) error {
	fs := flag.NewFlagSet("farmhand authorize-reporter", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.Usage = func() {
		fmt.Fprint(stderr, authorizeUsage)
		fs.PrintDefaults()
	}
	var (
		out, paramsPath, vaultHex, grantsCSV, reporterHex string
		chainID, nonce, expiresAt                         uint64
		expiresIn                                         time.Duration
		revoke, submit                                    bool
	)
	fs.StringVar(&out, "out", "", "authorization file to write (default "+config.EnvReporterAuthorizationFile+")")
	fs.StringVar(&paramsPath, "params", "", "take the chain ID, vault, and grant IDs from stock-trader.v1 parameters")
	fs.Uint64Var(&chainID, "chain-id", 0, "chain ID (instead of --params)")
	fs.StringVar(&vaultHex, "vault", "", "vault address (instead of --params)")
	fs.StringVar(&grantsCSV, "grants", "", "comma-separated grant IDs (instead of --params)")
	fs.StringVar(&reporterHex, "reporter", "", "reporter address (default: the address of "+config.EnvReporterKeyFile+")")
	fs.Uint64Var(&nonce, "nonce", 0, "authorization nonce; 0 picks one above the highest nonce in the existing file, or 1")
	fs.Uint64Var(&expiresAt, "expires-at", 0, "expiry as unix seconds")
	fs.DurationVar(&expiresIn, "expires-in", 0, "expiry as a duration from now, such as 720h")
	fs.BoolVar(&revoke, "revoke", false, "sign revocations: zero-address reporter, expiresAt 0, higher nonce")
	fs.BoolVar(&submit, "submit", false, "post each new authorization to "+config.EnvIndexerIngestURL+reporter.AuthorizationsPath)
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}

	if out == "" {
		out = strings.TrimSpace(getenv(config.EnvReporterAuthorizationFile))
	}
	if out == "" {
		return fmt.Errorf("set --out or %s", config.EnvReporterAuthorizationFile)
	}
	// Check the ingest URL before signing anything.
	var client *reporter.Client
	if submit {
		base := strings.TrimSpace(getenv(config.EnvIndexerIngestURL))
		if base == "" {
			return fmt.Errorf("--submit needs %s", config.EnvIndexerIngestURL)
		}
		c, err := reporter.NewClient(base, reporter.ClientOptions{})
		if err != nil {
			return err
		}
		client = c
	}

	// Chain, vault, and grants.
	var vault common.Address
	var grants []*big.Int
	if paramsPath != "" {
		if chainID != 0 || vaultHex != "" || grantsCSV != "" {
			return errors.New("use either --params or --chain-id, --vault, and --grants")
		}
		p, err := params.Load(paramsPath)
		if err != nil {
			return fmt.Errorf("params: %w", err)
		}
		chainID, vault = p.ChainID, p.Vault
		for _, g := range []*big.Int{p.GrantIDs.Buy, p.GrantIDs.Sell} {
			if g != nil {
				grants = append(grants, g)
			}
		}
	} else {
		if chainID == 0 || vaultHex == "" || grantsCSV == "" {
			return errors.New("set --params, or all of --chain-id, --vault, and --grants")
		}
		if !common.IsHexAddress(vaultHex) {
			return errors.New("--vault is not an address")
		}
		vault = common.HexToAddress(vaultHex)
		seen := map[string]bool{}
		for _, s := range strings.Split(grantsCSV, ",") {
			g, ok := new(big.Int).SetString(strings.TrimSpace(s), 10)
			if !ok || g.Sign() <= 0 {
				return fmt.Errorf("--grants: %q is not a positive grant ID", s)
			}
			if !seen[g.String()] {
				seen[g.String()] = true
				grants = append(grants, g)
			}
		}
	}

	// Operator key.
	opSrc, err := config.OperatorKeyFromEnv(config.Getenv(getenv))
	if err != nil {
		return err
	}
	if !opSrc.IsSet() {
		return fmt.Errorf("set %s, or %s with %s, to the operator key that signs the authorization",
			config.EnvOperatorKeyFile, config.EnvOperatorKeystoreFile, config.EnvOperatorPasswordFile)
	}
	opKey, err := opSrc.Load()
	if err != nil {
		return err
	}
	operator := crypto.PubkeyToAddress(opKey.PublicKey)

	// Reporter and expiry.
	var rep common.Address
	if revoke {
		if reporterHex != "" || expiresAt != 0 || expiresIn != 0 {
			return errors.New("--revoke signs the zero-address reporter with expiresAt 0; drop --reporter and --expires-*")
		}
	} else {
		switch {
		case reporterHex != "":
			if !common.IsHexAddress(reporterHex) {
				return errors.New("--reporter is not an address")
			}
			rep = common.HexToAddress(reporterHex)
		case strings.TrimSpace(getenv(config.EnvReporterKeyFile)) != "":
			k, err := config.ReadKeyFile(strings.TrimSpace(getenv(config.EnvReporterKeyFile)))
			if err != nil {
				return fmt.Errorf("%s: %w", config.EnvReporterKeyFile, err)
			}
			rep = crypto.PubkeyToAddress(k.PublicKey)
		default:
			return fmt.Errorf("set --reporter or %s", config.EnvReporterKeyFile)
		}
		if rep == (common.Address{}) {
			return errors.New("the zero-address reporter is a revocation; use --revoke")
		}
		if rep == operator {
			return errors.New("the reporter is the operator; reports must be signed by a separate reporter key")
		}
		if (expiresAt == 0) == (expiresIn == 0) {
			return errors.New("set exactly one of --expires-at and --expires-in")
		}
		if expiresIn != 0 {
			expiresAt = uint64(now().Add(expiresIn).Unix())
		}
		if expiresAt <= uint64(now().Unix()) {
			return errors.New("the expiry must be in the future")
		}
	}

	// Existing file: same chain, vault, and operator, and nonces only move up.
	var existing []reporter.SignedAuthorization
	if _, err := os.Stat(out); err == nil {
		if existing, err = reporter.ReadAuthorizations(out); err != nil {
			return fmt.Errorf("existing %s: %w", out, err)
		}
		e := existing[0]
		if e.ChainID != chainID || e.Authorization.Vault != vault || e.Authorization.Operator != operator {
			return fmt.Errorf("%s holds authorizations for another chain, vault, or operator", out)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	byGrant := map[string]reporter.SignedAuthorization{}
	for _, a := range existing {
		byGrant[a.Authorization.GrantID.String()] = a
	}
	// One file serves one reporter key: the farmhand refuses a file whose non-revocation entries name another
	// reporter. A reporter change must therefore cover every grant the file still authorizes, so the result never
	// mixes reporters.
	if !revoke {
		requested := map[string]bool{}
		for _, g := range grants {
			requested[g.String()] = true
		}
		var left []string
		for _, a := range existing {
			au := a.Authorization
			if !au.IsRevocation() && au.Reporter != rep && !requested[au.GrantID.String()] {
				left = append(left, au.GrantID.String())
			}
		}
		if len(left) > 0 {
			return fmt.Errorf("%s authorizes another reporter for grants %s; to change the reporter, include every grant it authorizes in --grants (or revoke them first)", out, strings.Join(left, ","))
		}
	}
	var highest uint64
	for _, g := range grants {
		if a, ok := byGrant[g.String()]; ok {
			highest = max(highest, a.Authorization.Nonce)
		}
	}
	if nonce == 0 {
		if highest == ^uint64(0) {
			return errors.New("nonce exhausted")
		}
		nonce = highest + 1
	} else if nonce <= highest {
		return fmt.Errorf("--nonce %d is not above the existing nonce %d", nonce, highest)
	}

	fresh := make([]reporter.SignedAuthorization, 0, len(grants))
	for _, g := range grants {
		a := report.Authorization{Vault: vault, GrantID: g, Operator: operator, Reporter: rep, Nonce: nonce, ExpiresAt: expiresAt}
		req, err := report.SignAuthorization(chainID, a, opKey)
		if err != nil {
			return fmt.Errorf("sign grant %s: %w", g, err)
		}
		s := reporter.SignedAuthorization{ChainID: chainID, Authorization: a, Request: req}
		fresh = append(fresh, s)
		byGrant[g.String()] = s
	}
	all := make([]reporter.SignedAuthorization, 0, len(byGrant))
	for _, a := range byGrant {
		all = append(all, a)
	}
	b, err := reporter.EncodeAuthorizations(all)
	if err != nil {
		return err
	}
	if err := reporter.WriteFileAtomic(out, b, 0o644); err != nil {
		return err
	}
	what := "authorized reporter " + rep.Hex() + " until " + strconv.FormatUint(expiresAt, 10)
	if revoke {
		what = "revoked reporting"
	}
	for _, a := range fresh {
		fmt.Fprintf(stdout, "grant %s: %s, nonce %d, signed by operator %s\n", a.Authorization.GrantID, what, nonce, operator.Hex())
	}
	fmt.Fprintf(stdout, "wrote %s\n", out)

	if client == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	var c submitCounts
	for _, a := range fresh {
		body, err := reporter.MarshalRequest(a.Request)
		if err != nil {
			return err
		}
		o := client.PostAuthorization(ctx, body)
		line := fmt.Sprintf("grant %s: submit %s", a.Authorization.GrantID, o.Status)
		if o.Code != "" {
			line += " (" + o.Code + ")"
		}
		if o.Problem != "" {
			line += " [" + o.Problem + "]"
		}
		switch reporter.ClassifyAuthorization(o) {
		case reporter.AnswerAccepted:
		case reporter.AnswerFinal:
			c.final++
			if revoke {
				line += ": revocation REJECTED, the old reporter is STILL AUTHORIZED at the indexer for this grant"
			} else {
				line += ": authorization REJECTED"
			}
		case reporter.AnswerMisconfigured:
			c.misconfigured++
			if revoke {
				line += ": revocation NOT STORED, the old reporter is STILL AUTHORIZED at the indexer for this grant; " +
					"fix the indexer configuration"
			} else {
				line += ": authorization NOT STORED; fix the indexer configuration"
			}
		default:
			c.none++
			if o.Status == reporter.StatusRejected {
				c.catchingUp++
				line += ": the indexer does not know this vault yet"
			}
		}
		fmt.Fprintln(stdout, line)
	}
	return submitError(revoke, c, len(fresh))
}

// submitCounts counts the --submit answers by reporter.ClassifyAuthorization class. catchingUp counts the answers
// without effect that were unknown-vault rejections; they are also in none.
type submitCounts struct{ final, misconfigured, none, catchingUp int }

// submitError explains the --submit outcome by class. A final rejection cannot be fixed by resending the same bytes,
// so the owner must sign again; the farmhand does not retry it during a run and submits it once at each startup while
// it stays in the file. A refusal a new signature cannot fix needs a configuration change, not a new signature; the
// farmhand submits it again during a run, as it does a request without an answer.
func submitError(revoke bool, c submitCounts, total int) error {
	what, one := "authorizations", "authorization"
	if revoke {
		what, one = "revocations", "revocation"
	}
	var parts []string
	if c.final > 0 {
		if revoke {
			parts = append(parts, fmt.Sprintf("%d of %d revocations were REJECTED by the indexer. A rejected revocation is not in "+
				"effect: the indexer kept its current authorization for those grants, so the old reporter is STILL AUTHORIZED "+
				"there (unless the indexer already holds a newer revocation). The rejection is final for these signed bytes: "+
				"a farmhand with signed reporting configured does not retry them during a run, but submits them once at each "+
				"startup while they stay in the file, and logs an error and audits each rejection. Sign a new revocation with "+
				"--revoke: for stale-nonce, with a --nonce above the indexer's nonce for the grant (the indexer serves it at "+
				"/v1/vaults/<vault>/grants/<grant>/authorization); for operator-mismatch, signed by the grant's current "+
				"on-chain operator as %s; then restart the farmhand", c.final, total, config.EnvOperatorKeyFile))
		} else {
			parts = append(parts, fmt.Sprintf("%d of %d authorizations were REJECTED by the indexer, so it will reject this "+
				"reporter's reports for those grants. The rejection is final for these signed bytes: the farmhand does not "+
				"retry them during a run, but submits them once at each startup while they stay in the file, and stops "+
				"reporting for the grant when they are rejected again. Sign a new authorization (for stale-nonce, with a "+
				"--nonce above the indexer's; for operator-mismatch, signed by the grant's current on-chain operator as %s; "+
				"for authorization-expired, with a later expiry), then restart the farmhand", c.final, total, config.EnvOperatorKeyFile))
		}
	}
	if c.misconfigured > 0 {
		effect := "the indexer did not store them and will reject this reporter's reports for those grants"
		if revoke {
			effect = "a revocation the indexer did not store is not in effect, so the old reporter is STILL AUTHORIZED " +
				"at the indexer for those grants"
		}
		parts = append(parts, fmt.Sprintf("%d of %d %s were NOT STORED: they were refused for a reason a new signature "+
			"cannot fix (unsupported-chain, malformed, payload-too-large, bad-signature, signer-mismatch, an HTTP error "+
			"without an indexer answer, or a code this farmhand does not know), and %s. Do not sign a new %s for this. "+
			"This command verified each signature with the indexer's own check before submitting it, so for malformed, "+
			"payload-too-large, bad-signature, or signer-mismatch the request was altered on the way or the indexer "+
			"verifies differently (check the indexer version and any proxy). Check that %s reaches the ingest listener "+
			"of the indexer for this chain directly, and that the indexer runs a matching version. The file is written, "+
			"and %s", c.misconfigured, total, what, effect, one, config.EnvIndexerIngestURL, retryText(revoke)))
	}
	if c.none > 0 {
		line := fmt.Sprintf("%d of %d %s got no answer from the indexer; the file is written, and %s", c.none, total, what, retryText(revoke))
		if c.catchingUp > 0 {
			line += fmt.Sprintf(". %d of them were refused with unknown-vault: the indexer has not followed the chain up to "+
				"this vault yet, for example while a new indexer catches up; if it persists, check that the indexer "+
				"follows this vault", c.catchingUp)
		}
		parts = append(parts, line)
	}
	if len(parts) == 0 {
		return nil
	}
	return errors.New(strings.Join(parts, ". "))
}

// retryText says when the farmhand submits again a request it keeps.
func retryText(revoke bool) string {
	if revoke {
		return "a farmhand with signed reporting configured submits them again at startup and before each queued tick " +
			"until the indexer stores them or rejects them for good"
	}
	return "the farmhand submits them again before each report for the grant until the indexer stores them or rejects " +
		"them for good"
}
