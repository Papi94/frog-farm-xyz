// Command settings builds and checks Farmhand settings transactions. It never signs or sends anything.
//
//	settings calldata -doc settings.json -adapter 0x...
//	    Prints the canonical JSON, settingsHash, the FFS1 suffix, and the calldata of the settings-only update
//	    vault.multicall([setAdapter(adapter, true)]) with the suffix appended.
//
//	settings check-tx -rpc URL -vault 0x... -tx 0x... [-calldata 0x...]
//	    Fetches the transaction and its receipt, checks that the vault's owner sent it to the vault with an
//	    owner-only event, decodes and validates the suffix, and with -calldata compares the transaction input with
//	    the calldata that was signed, byte for byte. Exits non-zero on any failure.
//
//	settings verify -rpc URL -indexer URL -vault 0x... -farmhand NAME -operator 0x...
//	    Runs the runner's check, settings.LoadAndVerify, against a live indexer and RPC, and prints the verified
//	    settingsHash or the settings-unverified reason.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/rpc"

	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

func main() {
	if len(os.Args) < 2 {
		usage()
	}
	var err error
	switch os.Args[1] {
	case "calldata":
		err = calldata(os.Args[2:])
	case "check-tx":
		err = checkTx(os.Args[2:])
	case "verify":
		err = verify(os.Args[2:])
	default:
		usage()
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "settings:", err)
		os.Exit(1)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: settings calldata -doc FILE -adapter ADDR | settings check-tx -rpc URL -vault ADDR -tx HASH [-calldata HEX] |\n"+
		"       settings verify -rpc URL -indexer URL -vault ADDR -farmhand NAME -operator ADDR")
	os.Exit(2)
}

func emit(v any) error {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func address(s string) (common.Address, error) {
	if !common.IsHexAddress(s) {
		return common.Address{}, fmt.Errorf("not an address: %q", s)
	}
	return common.HexToAddress(s), nil
}

func calldata(args []string) error {
	fs := flag.NewFlagSet("calldata", flag.ExitOnError)
	doc := fs.String("doc", "", "settings JSON file")
	adapterFlag := fs.String("adapter", "", "the vault's current adapter, re-enabled by the update")
	_ = fs.Parse(args)
	adapter, err := address(*adapterFlag)
	if err != nil {
		return err
	}
	b, err := os.ReadFile(*doc)
	if err != nil {
		return err
	}
	s, err := settings.Valid(b, nil)
	if err != nil {
		return err
	}
	setAdapter, err := vault.ABI.Pack("setAdapter", adapter, true)
	if err != nil {
		return err
	}
	call, err := vault.ABI.Pack("multicall", [][]byte{setAdapter})
	if err != nil {
		return err
	}
	suffix, err := settings.EncodeSuffix(s.Canonical)
	if err != nil {
		return err
	}
	return emit(map[string]any{
		"farmhand": s.Farmhand, "canonical": string(s.Canonical), "settingsHash": s.Hash,
		"suffixHex": hexutil.Encode(suffix), "callHex": hexutil.Encode(call),
		"calldataHex": hexutil.Encode(append(call, suffix...)),
	})
}

func checkTx(args []string) error {
	fs := flag.NewFlagSet("check-tx", flag.ExitOnError)
	rpcURL := fs.String("rpc", "", "JSON-RPC URL")
	vaultFlag := fs.String("vault", "", "vault address")
	txFlag := fs.String("tx", "", "transaction hash")
	signed := fs.String("calldata", "", "optional calldata that was signed, to compare byte for byte")
	_ = fs.Parse(args)
	v, err := address(*vaultFlag)
	if err != nil {
		return err
	}
	txHash, err := hexutil.Decode(*txFlag)
	if err != nil || len(txHash) != common.HashLength {
		return errors.New("-tx must be a 32-byte hash")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	client, err := rpc.DialContext(ctx, *rpcURL)
	if err != nil {
		return errors.New("cannot reach the RPC endpoint")
	}
	defer client.Close()
	chain := settings.EthChain{RPC: client}
	id, err := chain.ChainID(ctx)
	if err != nil {
		return fmt.Errorf("eth_chainId: %w", err)
	}
	tx, err := chain.Transaction(ctx, common.BytesToHash(txHash))
	if err != nil {
		return err
	}
	owner, err := chain.Owner(ctx, v)
	if err != nil {
		return fmt.Errorf("owner(): %w", err)
	}
	out := map[string]any{
		"chainId": id, "tx": tx.Hash, "block": tx.Block, "status": tx.Status, "from": tx.From, "to": tx.To,
		"owner": owner, "inputBytes": len(tx.Input),
	}
	failed := false
	// On Hedera a long-zero sender is resolved through the mirror node, exactly as the indexer and runner do.
	if err := settings.ResolveSender(ctx, id, &tx, owner, settings.NewMirrorClient(id, "")); err != nil {
		return fmt.Errorf("resolve the sender through the mirror node: %w", err)
	}
	if tx.FromEVM != nil {
		out["fromEvm"] = tx.FromEVM
	}
	if err := settings.Bind(tx, v, owner); err != nil {
		out["binding"], failed = settings.CodeOf(err), true
	} else {
		out["binding"] = "ok"
	}
	call, suffix, err := settings.SplitCalldata(tx.Input)
	if err != nil {
		out["decode"], failed = settings.CodeOf(err), true
	} else {
		out["callBytes"], out["suffixBytes"], out["suffixHex"] = len(call), len(suffix), hexutil.Encode(suffix)
		canonical, err := settings.FromCalldata(tx.Input)
		if err != nil {
			out["decode"], failed = settings.CodeOf(err), true
		} else {
			s, issues, err := settings.Check(canonical, nil)
			switch {
			case err != nil:
				out["decode"], failed = settings.CodeOf(err), true
			default:
				out["decode"], out["farmhand"], out["settingsHash"], out["canonical"] = "ok", s.Farmhand, s.Hash, string(s.Canonical)
				out["issues"] = issues
				failed = failed || len(issues) > 0
			}
		}
	}
	if *signed != "" {
		want, err := hexutil.Decode(*signed)
		if err != nil {
			return errors.New("-calldata is not hex")
		}
		same := bytes.Equal(want, tx.Input)
		out["inputMatchesSigned"] = same
		if !same {
			failed = true
			n := 0
			for n < len(want) && n < len(tx.Input) && want[n] == tx.Input[n] {
				n++
			}
			out["firstDifferenceAt"], out["signedBytes"] = n, len(want)
		}
	}
	if err := emit(out); err != nil {
		return err
	}
	if failed {
		return errors.New("check failed")
	}
	return nil
}

func verify(args []string) error {
	fs := flag.NewFlagSet("verify", flag.ExitOnError)
	rpcURL := fs.String("rpc", "", "JSON-RPC URL")
	indexerURL := fs.String("indexer", "", "indexer read API origin")
	vaultFlag := fs.String("vault", "", "vault address")
	farmhand := fs.String("farmhand", "", "Farmhand name, such as trench-digger")
	operatorFlag := fs.String("operator", "", "the Farmhand's operator; only its grants form the permit")
	_ = fs.Parse(args)
	v, err := address(*vaultFlag)
	if err != nil {
		return err
	}
	op, err := address(*operatorFlag)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	client, err := rpc.DialContext(ctx, *rpcURL)
	if err != nil {
		return errors.New("cannot reach the RPC endpoint")
	}
	defer client.Close()
	ec := settings.EthChain{RPC: client, Operator: op}
	if id, err := ec.ChainID(ctx); err == nil && settings.IsHedera(id) {
		ec.Mirror = settings.NewMirrorClient(id, "")
	}
	s, h, err := settings.LoadAndVerify(ctx, ec,
		settings.IndexerClient{BaseURL: *indexerURL}, v, *farmhand)
	var ue *settings.UnverifiedError
	if errors.As(err, &ue) {
		_ = emit(map[string]any{"verified": false, "hold": settings.HoldCode, "reason": ue.Reason, "transient": ue.Transient})
		return err
	}
	if err != nil {
		return err
	}
	return emit(map[string]any{"verified": true, "farmhand": s.Farmhand, "rulebook": s.Rulebook, "settingsHash": h,
		"canonical": string(s.Canonical)})
}
