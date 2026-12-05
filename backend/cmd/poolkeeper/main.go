// Command poolkeeper re-centres a Frog Farm testnet Uniswap v3 pool to its Chainlink price. TESTNET ONLY.
//
// On testnet there are no arbitrageurs, so a pool that Frog Farm seeded at the Chainlink price drifts away from it
// whenever Chainlink moves, and the vaults' Chainlink floor then rejects every trade through it. poolkeeper stands in
// for the missing arbitrageurs, openly: run once (a systemd timer runs it every minute), it
//
//  1. reads the pool's slot0 and liquidity and the two tokens' Chainlink USD feeds (from the chain config);
//  2. when the pool price is more than -threshold-bps from the Chainlink price, or within it but the last oracle
//     observation is older than -observe-seconds and a re-centre would move the tick, swaps through SwapRouter02
//     with exactInputSingle and sqrtPriceLimitX96 at the Chainlink price, or at most -step-bps from the current
//     price, so the swap stops exactly there. A large gap closes over several runs (a timer runs it every minute),
//     and the spot never jumps further from its own time-weighted average than one step;
//  3. caps each run at -run-bps and each UTC day at -day-bps of the pool's reserve of the input token, so a broken
//     feed cannot drain the keeper or the pool, and spends at most -day-gas-eth of gas per UTC day;
//  4. approves the router for exactly the swap's input, and resets every router allowance to zero after the swap,
//     on failure too, and at the start of each run, so the keeper key never leaves a standing approval;
//  5. never trades while the house operator has a pending transaction or within -guard-seconds of a fleet tick
//     the indexer announces (heartbeat nextCheckAt of any vault the operator serves); it waits, up to -max-wait;
//  6. logs every run as JSON and keeps the day's totals in -state. Before it sends anything for a swap it saves a
//     reservation of the swap's input there, counted against the daily cap until the swap settles, so a crash or a
//     failed save after the swap can never let a later run exceed the cap.
//
// Its re-centring swaps move the tick, so they also write pool observations for TWAP readers.
//
//	poolkeeper -chain-config base-sepolia.json -pool 0x... -router 0x... -indexer http://127.0.0.1:8788 \
//	    -operator 0x... -state /var/lib/frogfarm-poolkeeper/state.json [-dry-run]
//
// The keeper key comes from KEEPER_KEY_FILE (hex, as REPORTER_KEY_FILE). It holds only minted test tokens and a
// little gas. It is never the deployer key.
package main

import (
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"math/big"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	ethereum "github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/ethclient"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
)

const abiJSON = `[
{"name":"slot0","type":"function","stateMutability":"view","inputs":[],"outputs":[{"name":"sqrtPriceX96","type":"uint160"},{"name":"tick","type":"int24"},{"name":"observationIndex","type":"uint16"},{"name":"observationCardinality","type":"uint16"},{"name":"observationCardinalityNext","type":"uint16"},{"name":"feeProtocol","type":"uint8"},{"name":"unlocked","type":"bool"}]},
{"name":"liquidity","type":"function","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"uint128"}]},
{"name":"token0","type":"function","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"address"}]},
{"name":"token1","type":"function","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"address"}]},
{"name":"fee","type":"function","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"uint24"}]},
{"name":"observations","type":"function","stateMutability":"view","inputs":[{"name":"i","type":"uint256"}],"outputs":[{"name":"blockTimestamp","type":"uint32"},{"name":"tickCumulative","type":"int56"},{"name":"secondsPerLiquidityCumulativeX128","type":"uint160"},{"name":"initialized","type":"bool"}]},
{"name":"latestRoundData","type":"function","stateMutability":"view","inputs":[],"outputs":[{"name":"roundId","type":"uint80"},{"name":"answer","type":"int256"},{"name":"startedAt","type":"uint256"},{"name":"updatedAt","type":"uint256"},{"name":"answeredInRound","type":"uint80"}]},
{"name":"decimals","type":"function","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"uint8"}]},
{"name":"balanceOf","type":"function","stateMutability":"view","inputs":[{"name":"a","type":"address"}],"outputs":[{"name":"","type":"uint256"}]},
{"name":"allowance","type":"function","stateMutability":"view","inputs":[{"name":"o","type":"address"},{"name":"s","type":"address"}],"outputs":[{"name":"","type":"uint256"}]},
{"name":"approve","type":"function","stateMutability":"nonpayable","inputs":[{"name":"s","type":"address"},{"name":"a","type":"uint256"}],"outputs":[{"name":"","type":"bool"}]},
{"name":"exactInputSingle","type":"function","stateMutability":"payable","inputs":[{"name":"params","type":"tuple","components":[{"name":"tokenIn","type":"address"},{"name":"tokenOut","type":"address"},{"name":"fee","type":"uint24"},{"name":"recipient","type":"address"},{"name":"amountIn","type":"uint256"},{"name":"amountOutMinimum","type":"uint256"},{"name":"sqrtPriceLimitX96","type":"uint160"}]}],"outputs":[{"name":"amountOut","type":"uint256"}]}
]`

type options struct {
	chainConfig, stateFile, indexer string
	pool, router, operator          common.Address
	thresholdBps, runBps, dayBps    int64
	stepBps                         int64
	dayGasWei                       *big.Int
	observeSeconds, maxStaleness    int64
	guard, maxWait, receiptWait     time.Duration
	maxFeeWei                       *big.Int
	slippageBps                     int64
	dryRun                          bool
}

func main() {
	var o options
	var pool, router, operator string
	var maxFeeGwei, dayGasEth float64
	flag.StringVar(&o.chainConfig, "chain-config", "", "chain config JSON (RPC, chain ID, tokens with their Chainlink feeds)")
	flag.StringVar(&pool, "pool", "", "Uniswap v3 pool to keep at the Chainlink price")
	flag.StringVar(&router, "router", "", "SwapRouter02")
	flag.StringVar(&o.indexer, "indexer", "", "indexer read API, to see fleet ticks (empty: only the pending-nonce check)")
	flag.StringVar(&operator, "operator", "", "house Farmhand operator whose trades the keeper must not share a block with")
	flag.StringVar(&o.stateFile, "state", "", "state file with the UTC day's totals")
	flag.Int64Var(&o.thresholdBps, "threshold-bps", 30, "re-centre when the pool is more than this far from Chainlink")
	flag.Int64Var(&o.stepBps, "step-bps", 40, "move the spot at most this far per run, so a TWAP can follow")
	flag.Float64Var(&dayGasEth, "day-gas-eth", 0.0001, "gas budget per UTC day, in ETH (about 130 swaps on Base Sepolia)")
	flag.Int64Var(&o.runBps, "run-bps", 200, "per-run cap, basis points of the pool's reserve of the input token")
	flag.Int64Var(&o.dayBps, "day-bps", 1_000, "per-UTC-day cap, basis points of the pool's reserve of the input token")
	flag.Int64Var(&o.observeSeconds, "observe-seconds", 1_800, "inside the threshold, still re-centre when the last observation is this old and the tick would move (0: never)")
	flag.Int64Var(&o.maxStaleness, "max-staleness", 90_000, "refuse a Chainlink answer older than this many seconds")
	flag.Int64Var(&o.slippageBps, "slippage-bps", 100, "minimum output below the expected output, in basis points")
	flag.DurationVar(&o.guard, "guard", 45*time.Second, "keep this far from an announced fleet tick")
	flag.DurationVar(&o.maxWait, "max-wait", 50*time.Second, "longest wait for a fleet tick or pending operator transaction to clear; below the 1-minute timer, so runs never overlap")
	flag.DurationVar(&o.receiptWait, "receipt-wait", 120*time.Second, "receipt timeout")
	flag.Float64Var(&maxFeeGwei, "max-fee-gwei", 1, "maxFeePerGas cap")
	flag.BoolVar(&o.dryRun, "dry-run", false, "decide and log, never send")
	flag.Parse()

	logger := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	for name, v := range map[string]string{"pool": pool, "router": router} {
		if !common.IsHexAddress(v) {
			fail(logger, fmt.Errorf("-%s must be an address", name))
		}
	}
	o.pool, o.router = common.HexToAddress(pool), common.HexToAddress(router)
	if operator != "" {
		if !common.IsHexAddress(operator) {
			fail(logger, errors.New("-operator must be an address"))
		}
		o.operator = common.HexToAddress(operator)
	}
	if o.chainConfig == "" || o.stateFile == "" {
		fail(logger, errors.New("-chain-config and -state are required"))
	}
	if o.thresholdBps < 1 || o.runBps < 1 || o.runBps > 1_000 || o.dayBps < o.runBps || o.dayBps > 5_000 ||
		o.stepBps < 1 || o.stepBps > 500 || dayGasEth <= 0 || dayGasEth > 0.002 {
		fail(logger, errors.New("need 1 <= threshold-bps, 1 <= run-bps <= 1000, run-bps <= day-bps <= 5000, 1 <= step-bps <= 500, 0 < day-gas-eth <= 0.002"))
	}
	o.maxFeeWei, _ = new(big.Float).Mul(big.NewFloat(maxFeeGwei), big.NewFloat(1e9)).Int(nil)
	o.dayGasWei, _ = new(big.Float).Mul(big.NewFloat(dayGasEth), big.NewFloat(1e18)).Int(nil)

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()
	if err := run(ctx, o, logger); err != nil {
		fail(logger, err)
	}
}

func fail(logger *slog.Logger, err error) {
	logger.Error("poolkeeper run failed", "err", err.Error())
	os.Exit(1)
}

// nonceSource reads an account's latest and pending nonces; *ethclient.Client is one.
type nonceSource interface {
	PendingNonceAt(ctx context.Context, account common.Address) (uint64, error)
	NonceAt(ctx context.Context, account common.Address, blockNumber *big.Int) (uint64, error)
}

// receiptSource reads transaction receipts; *ethclient.Client is one.
type receiptSource interface {
	TransactionReceipt(ctx context.Context, txHash common.Hash) (*types.Receipt, error)
}

type keeper struct {
	o        options
	log      *slog.Logger
	ec       *ethclient.Client
	nonces   nonceSource
	receipts receiptSource
	clock    func() time.Time
	abi      abi.ABI
	key      *ecdsa.PrivateKey
	from     common.Address
	chain    *big.Int
	tokens   [2]tokenInfo
	fee      int64
}

type tokenInfo struct {
	Symbol   string
	Address  common.Address
	Feed     common.Address
	Decimals int
}

type poolState struct {
	SqrtP, Liquidity *big.Int
	Tick             int64
	ObsTime          int64
	Cardinality      uint16
}

// testnetChains are the only chains poolkeeper runs on. It trades with a hot key and exists only because nobody
// arbitrages a testnet pool; on a mainnet it would be an unattended trader, so any other chain is refused before the
// RPC is dialled, the key is read, or a transaction is built.
var testnetChains = map[uint64]string{84532: "Base Sepolia", 296: "Hedera testnet"}

// requireTestnet refuses every chain outside testnetChains.
func requireTestnet(chainID uint64) error {
	if _, ok := testnetChains[chainID]; !ok {
		return fmt.Errorf("poolkeeper is TESTNET ONLY: chain %d is not an allowed testnet (84532 Base Sepolia, 296 Hedera testnet)", chainID)
	}
	return nil
}

func run(ctx context.Context, o options, logger *slog.Logger) error {
	ch, err := config.LoadChain(o.chainConfig)
	if err != nil {
		return err
	}
	if err := requireTestnet(ch.ChainID); err != nil {
		return err
	}
	k := &keeper{o: o, log: logger, clock: time.Now}
	if k.abi, err = abi.JSON(strings.NewReader(abiJSON)); err != nil {
		return err
	}
	if k.ec, err = ethclient.DialContext(ctx, ch.RPCURL); err != nil {
		return err
	}
	defer k.ec.Close()
	k.nonces, k.receipts = k.ec, k.ec
	if k.chain, err = k.ec.ChainID(ctx); err != nil {
		return err
	}
	if k.chain.Uint64() != ch.ChainID {
		return fmt.Errorf("RPC chain %d, config chain %d", k.chain, ch.ChainID)
	}
	if err := requireTestnet(k.chain.Uint64()); err != nil {
		return err
	}
	if !o.dryRun {
		path := os.Getenv("KEEPER_KEY_FILE")
		if path == "" {
			return errors.New("KEEPER_KEY_FILE is not set (use -dry-run to only decide)")
		}
		if k.key, err = config.ReadKeyFile(path); err != nil {
			return err
		}
		k.from = crypto.PubkeyToAddress(k.key.PublicKey)
	}
	for i, m := range []string{"token0", "token1"} {
		var a common.Address
		if err := k.call(ctx, o.pool, m, &a); err != nil {
			return err
		}
		t, ok := ch.Token(a)
		if !ok || t.Feed == (common.Address{}) {
			return fmt.Errorf("pool %s %s is not a chain-config token with a feed", m, a)
		}
		var dec uint8
		if err := k.call(ctx, a, "decimals", &dec); err != nil {
			return err
		}
		k.tokens[i] = tokenInfo{Symbol: t.Symbol, Address: a, Feed: t.Feed, Decimals: int(dec)}
	}
	var fee *big.Int
	if err := k.call(ctx, o.pool, "fee", &fee); err != nil {
		return err
	}
	k.fee = fee.Int64()
	// One run at a time per state file: a manual run during a timer run would race on nonces, router allowances and
	// the day's totals.
	lock, err := lockState(o.stateFile)
	if err != nil {
		return err
	}
	defer lock.Close()
	return k.once(ctx)
}

func (k *keeper) once(ctx context.Context) error {
	st, err := loadState(k.o.stateFile)
	if err != nil {
		return err
	}
	now := k.clock().UTC()
	st.rollover(now)
	k.reconcile(ctx, st, now)
	if !k.o.dryRun {
		// Clear any router allowance an interrupted run left, before anything else.
		if err := k.clearAllowances(ctx, st); err != nil {
			_ = st.save(k.o.stateFile)
			return err
		}
	}

	ps, err := k.readPool(ctx)
	if err != nil {
		return err
	}
	answers, feedDec, err := k.readFeeds(ctx, now)
	if err != nil {
		return err
	}
	target, err := targetSqrtPriceX96(answers[0], feedDec[0], k.tokens[0].Decimals, answers[1], feedDec[1], k.tokens[1].Decimals)
	if err != nil {
		return err
	}
	dev := deviationBps(ps.SqrtP, target)
	poolPrice := humanPrice(ps.SqrtP, k.tokens[0].Decimals, k.tokens[1].Decimals)
	oraclePrice := humanPrice(target, k.tokens[0].Decimals, k.tokens[1].Decimals)
	obsAge := now.Unix() - ps.ObsTime
	base := []any{"pool", k.o.pool.Hex(), "poolPrice", poolPrice, "chainlinkPrice", oraclePrice, "deviationBps", dev,
		"thresholdBps", k.o.thresholdBps, "tick", ps.Tick, "targetTick", tickAt(target), "observationAgeSeconds", obsAge,
		"cardinality", ps.Cardinality}

	reason := ""
	switch {
	case dev > k.o.thresholdBps:
		reason = "outside-threshold"
	case k.o.observeSeconds > 0 && obsAge >= k.o.observeSeconds && tickAt(target) != ps.Tick:
		reason = "refresh-observation"
	default:
		k.log.Info("poolkeeper in band; no swap", base...)
		st.record(now, "in-band", "", nil, false)
		return st.save(k.o.stateFile)
	}

	step := stepTarget(ps.SqrtP, target, k.o.stepBps)
	mv := moveTo(ps.Liquidity, ps.SqrtP, step)
	in := 1
	if mv.ZeroForOne {
		in = 0
	}
	gross := withFee(mv.In, k.fee)
	r0, r1 := reserves(ps.Liquidity, ps.SqrtP)
	reserve := []*big.Int{r0, r1}[in]
	runCap := fraction(reserve, k.o.runBps)
	amountIn, capped := minBig(gross, runCap, dayRemaining(st, in, reserve, k.o.dayBps))
	if amountIn.Sign() <= 0 {
		k.log.Warn("poolkeeper daily cap reached; no swap", append(base, "reason", reason, "tokenIn", k.tokens[in].Symbol)...)
		st.record(now, "day-cap", reason, nil, false)
		return st.save(k.o.stateFile)
	}
	// Expected output: exact for a full move, proportional (a lower bound on a convex curve) for a capped one.
	expectedOut := new(big.Int).Div(new(big.Int).Mul(mv.Out, amountIn), gross)
	minOut := fraction(expectedOut, 10_000-k.o.slippageBps)
	if minOut.Sign() <= 0 {
		// A move this small rounds the floor to zero; never send a swap with amountOutMinimum 0.
		k.log.Info("poolkeeper move too small for a non-zero minimum output; no swap", append(base, "reason", reason,
			"tokenIn", k.tokens[in].Symbol, "amountIn", amountIn.String(), "expectedOut", expectedOut.String())...)
		st.record(now, "too-small", reason, nil, false)
		return st.save(k.o.stateFile)
	}
	plan := append(base, "reason", reason, "tokenIn", k.tokens[in].Symbol, "amountIn", amountIn.String(),
		"fullMoveIn", gross.String(), "capped", capped, "expectedOut", expectedOut.String(), "minOut", minOut.String(),
		"sqrtPriceLimitX96", step.String(), "stepped", step.Cmp(target) != 0,
		"stepPrice", humanPrice(step, k.tokens[0].Decimals, k.tokens[1].Decimals), "gasSpentTodayWei", st.gas().String())
	if k.o.dryRun {
		k.log.Info("poolkeeper dry run: would re-centre", plan...)
		return nil
	}
	if st.gas().Cmp(k.o.dayGasWei) >= 0 {
		k.log.Warn("poolkeeper daily gas budget reached; no swap", append(plan, "dayGasWei", k.o.dayGasWei.String())...)
		st.record(now, "day-gas-cap", reason, nil, false)
		return st.save(k.o.stateFile)
	}
	if err := k.waitClear(ctx); err != nil {
		k.log.Warn("poolkeeper skipped: fleet activity", append(plan, "why", err.Error())...)
		st.record(now, "skipped-fleet", reason, nil, false)
		return st.save(k.o.stateFile)
	}

	tokenIn, tokenOut := k.tokens[in].Address, k.tokens[1-in].Address
	var bal *big.Int
	if err := k.call(ctx, tokenIn, "balanceOf", &bal, k.from); err != nil {
		return err
	}
	if bal.Cmp(amountIn) < 0 {
		return fmt.Errorf("keeper holds %s %s, needs %s; top it up", bal, k.tokens[in].Symbol, amountIn)
	}
	type params struct {
		TokenIn, TokenOut common.Address
		Fee               *big.Int
		Recipient         common.Address
		AmountIn          *big.Int
		AmountOutMinimum  *big.Int
		SqrtPriceLimitX96 *big.Int
	}
	h, gas, err := k.guardedSwap(st, now, in, tokenIn, amountIn, reason, capped, func(beforeSwap func(common.Hash, uint64) error) (common.Hash, *big.Int, error) {
		// Exact approval for this swap only. The allowance is zero here (cleared at the start of the run), and
		// whatever the swap leaves (a limit-price fill can use a little less) is reset to zero below, on failure too.
		data, err := k.abi.Pack("approve", k.o.router, amountIn)
		if err != nil {
			return common.Hash{}, nil, swapNotSent(err)
		}
		ah, agas, err := k.send(ctx, tokenIn, data, nil)
		st.addGas(agas)
		if err != nil {
			return common.Hash{}, nil, swapNotSent(fmt.Errorf("approve: %w", err))
		}
		k.log.Info("poolkeeper approved the router for exactly the swap input", "token", k.tokens[in].Symbol, "amount", amountIn.String(), "tx", ah.Hex())
		data, err = k.abi.Pack("exactInputSingle", params{tokenIn, tokenOut, big.NewInt(k.fee), k.from, amountIn, minOut, step})
		if err != nil {
			return common.Hash{}, nil, swapNotSent(err)
		}
		h, gas, err := k.send(ctx, k.o.router, data, beforeSwap)
		st.addGas(gas)
		return h, gas, err
	})
	if err != nil {
		_ = k.clearAllowances(ctx, st)
		_ = st.save(k.o.stateFile)
		return err
	}
	if err := k.clearAllowances(ctx, st); err != nil {
		_ = st.save(k.o.stateFile)
		return err
	}
	after, err := k.readPool(ctx)
	if err != nil {
		_ = st.save(k.o.stateFile)
		return err
	}
	k.log.Info("poolkeeper re-centred", append(plan, "tx", h.Hex(),
		"poolPriceAfter", humanPrice(after.SqrtP, k.tokens[0].Decimals, k.tokens[1].Decimals),
		"deviationBpsAfter", deviationBps(after.SqrtP, target), "stepBpsMoved", deviationBps(after.SqrtP, ps.SqrtP),
		"tickAfter", after.Tick, "cardinalityAfter", after.Cardinality, "gasWei", gas.String(), "gasSpentTodayWei", st.gas().String())...)
	return st.save(k.o.stateFile)
}

// errNotBroadcast marks a send that failed before its transaction reached any node: it can never execute.
// errSwapNotSent marks a swap attempt that stopped before the swap was signed (its approval failed, for one).
// errReverted marks a transaction that was mined and reverted. Any other send error is ambiguous: the transaction may
// still execute.
var (
	errNotBroadcast = errors.New("not broadcast")
	errSwapNotSent  = errors.New("swap not sent")
	errReverted     = errors.New("reverted")
)

func notBroadcast(err error) error { return fmt.Errorf("%w (%w)", err, errNotBroadcast) }

func swapNotSent(err error) error { return fmt.Errorf("%w (%w)", err, errSwapNotSent) }

// dayRemaining is how much more of token in the keeper may swap today: the day cap less settled swaps and open
// reservations, including those a crashed or failed run left.
func dayRemaining(st *state, in int, reserve *big.Int, dayBps int64) *big.Int {
	return new(big.Int).Sub(fraction(reserve, dayBps), st.committed(in))
}

// guardedSwap runs send (the approval and the swap) under a reservation of amountIn against today's cap.
//
//  1. The reservation is saved to the state file before send is called. If that save fails, send is never called.
//  2. send calls beforeSwap with the signed swap's hash and nonce just before broadcasting it; beforeSwap saves them
//     with the reservation, and if that save fails send must not broadcast (it returns errNotBroadcast).
//  3. After send: success finalises the reservation into the day's spent total; a failure that proves no tokens moved
//     (errNotBroadcast, errSwapNotSent, errReverted) releases it; any other failure (a receipt timeout, an ambiguous send error) keeps
//     it open, counted against the day's cap, for a later run to settle from the receipt.
//
// A crash or a failed save at any point leaves at least the reservation on disk, so the next run never overspends.
func (k *keeper) guardedSwap(st *state, now time.Time, in int, token common.Address, amountIn *big.Int, reason string, capped bool,
	send func(beforeSwap func(common.Hash, uint64) error) (common.Hash, *big.Int, error)) (common.Hash, *big.Int, error) {
	res := st.reserve(now, in, token, amountIn)
	if err := st.save(k.o.stateFile); err != nil {
		st.release(res)
		return common.Hash{}, new(big.Int), fmt.Errorf("save swap reservation (nothing sent): %w", err)
	}
	h, gas, err := send(func(h common.Hash, nonce uint64) error {
		res.Tx, res.Nonce = h.Hex(), &nonce
		return st.save(k.o.stateFile)
	})
	if gas == nil {
		gas = new(big.Int)
	}
	switch {
	case err == nil:
		st.finalise(res)
		st.record(now, "swapped", reason, &h, capped)
		if serr := st.save(k.o.stateFile); serr != nil {
			// The reservation, with the swap's hash, is still on disk: the next run counts it and settles it.
			return h, gas, fmt.Errorf("save state after swap %s: %w", h.Hex(), serr)
		}
		return h, gas, nil
	case errors.Is(err, errNotBroadcast) || errors.Is(err, errSwapNotSent) || errors.Is(err, errReverted):
		st.release(res)
		st.record(now, "failed", reason, nil, false)
	default:
		var tx *common.Hash
		if res.Tx != "" {
			t := common.HexToHash(res.Tx)
			tx = &t
		}
		k.log.Warn("poolkeeper swap outcome unknown; its input stays reserved against today's cap", "tx", res.Tx, "amountIn", res.Amount, "err", err.Error())
		st.record(now, "unsettled", reason, tx, capped)
	}
	_ = st.save(k.o.stateFile)
	return h, gas, fmt.Errorf("swap: %w", err)
}

// reconcile settles today's open reservations whose swap hash has a receipt: success finalises the input as spent,
// a revert releases it. One without a receipt (or without a hash: the run stopped before signing) keeps counting.
func (k *keeper) reconcile(ctx context.Context, st *state, now time.Time) {
	if k.receipts == nil {
		return
	}
	for _, r := range append([]*reservation(nil), st.Pending...) {
		if r.Tx == "" {
			continue
		}
		h := common.HexToHash(r.Tx)
		rc, err := k.receipts.TransactionReceipt(ctx, h)
		if err != nil || rc == nil {
			continue
		}
		if rc.Status == types.ReceiptStatusSuccessful {
			st.finalise(r)
			st.record(now, "swapped", "reconciled", &h, false)
		} else {
			st.release(r)
			st.record(now, "failed", "reconciled-revert", &h, false)
		}
		k.log.Info("poolkeeper settled a reserved swap from its receipt", "tx", r.Tx, "status", rc.Status, "amountIn", r.Amount)
	}
}

// clearAllowances resets the keeper's allowance to the router to zero for both pool tokens, when it is not already.
func (k *keeper) clearAllowances(ctx context.Context, st *state) error {
	for _, t := range k.tokens {
		var allowance *big.Int
		if err := k.call(ctx, t.Address, "allowance", &allowance, k.from, k.o.router); err != nil {
			return err
		}
		if allowance.Sign() == 0 {
			continue
		}
		data, err := k.abi.Pack("approve", k.o.router, new(big.Int))
		if err != nil {
			return err
		}
		h, gas, err := k.send(ctx, t.Address, data, nil)
		st.addGas(gas)
		if err != nil {
			k.log.Error("ALERT poolkeeper could not reset its router allowance", "token", t.Symbol, "allowance", allowance.String(), "err", err.Error())
			return fmt.Errorf("reset %s allowance: %w", t.Symbol, err)
		}
		k.log.Info("poolkeeper reset its router allowance to zero", "token", t.Symbol, "was", allowance.String(), "tx", h.Hex())
	}
	return nil
}

func minBig(first *big.Int, rest ...*big.Int) (*big.Int, bool) {
	m, capped := first, false
	for _, x := range rest {
		if x.Cmp(m) < 0 {
			m, capped = x, true
		}
	}
	return new(big.Int).Set(m), capped
}

func (k *keeper) call(ctx context.Context, to common.Address, method string, out any, args ...any) error {
	data, err := k.abi.Pack(method, args...)
	if err != nil {
		return err
	}
	res, err := k.ec.CallContract(ctx, ethereum.CallMsg{To: &to, Data: data}, nil)
	if err != nil {
		return fmt.Errorf("%s on %s: %w", method, to, err)
	}
	vals, err := k.abi.Unpack(method, res)
	if err != nil {
		return fmt.Errorf("%s on %s: %w", method, to, err)
	}
	if out == nil {
		return nil
	}
	if p, ok := out.(*[]any); ok {
		*p = vals
		return nil
	}
	return k.abi.UnpackIntoInterface(out, method, res)
}

func (k *keeper) readPool(ctx context.Context) (poolState, error) {
	var s0 []any
	if err := k.call(ctx, k.o.pool, "slot0", &s0); err != nil {
		return poolState{}, err
	}
	var liq *big.Int
	if err := k.call(ctx, k.o.pool, "liquidity", &liq); err != nil {
		return poolState{}, err
	}
	if liq.Sign() == 0 {
		return poolState{}, errors.New("pool has no in-range liquidity")
	}
	ps := poolState{SqrtP: s0[0].(*big.Int), Tick: s0[1].(*big.Int).Int64(), Liquidity: liq, Cardinality: s0[3].(uint16)}
	var obs []any
	if err := k.call(ctx, k.o.pool, "observations", &obs, big.NewInt(int64(s0[2].(uint16)))); err != nil {
		return poolState{}, err
	}
	ps.ObsTime = int64(obs[0].(uint32))
	return ps, nil
}

func (k *keeper) readFeeds(ctx context.Context, now time.Time) ([2]*big.Int, [2]int, error) {
	var answers [2]*big.Int
	var decs [2]int
	for i, t := range k.tokens {
		var r []any
		if err := k.call(ctx, t.Feed, "latestRoundData", &r); err != nil {
			return answers, decs, err
		}
		answer, updated := r[1].(*big.Int), r[3].(*big.Int)
		if answer.Sign() <= 0 || now.Unix()-updated.Int64() > k.o.maxStaleness {
			return answers, decs, fmt.Errorf("%s feed %s answer %s updated %s: invalid or stale", t.Symbol, t.Feed, answer, updated)
		}
		var d uint8
		if err := k.call(ctx, t.Feed, "decimals", &d); err != nil {
			return answers, decs, err
		}
		answers[i], decs[i] = answer, int(d)
	}
	return answers, decs, nil
}

// waitClear returns nil once the house operator has no pending transaction and no announced fleet tick is within
// the guard, waiting up to maxWait.
func (k *keeper) waitClear(ctx context.Context) error {
	deadline := k.clock().Add(k.o.maxWait)
	for {
		why, until, err := k.fleetBusy(ctx)
		if err != nil {
			return err
		}
		if why == "" {
			return nil
		}
		if until.After(deadline) {
			return errors.New(why)
		}
		k.log.Info("poolkeeper waiting for fleet activity to clear", "why", why, "until", until.UTC().Format(time.RFC3339))
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Until(until)):
		}
	}
}

func (k *keeper) fleetBusy(ctx context.Context) (string, time.Time, error) {
	if k.o.operator == (common.Address{}) {
		return "", time.Time{}, nil
	}
	pending, err := k.nonces.PendingNonceAt(ctx, k.o.operator)
	if err != nil {
		return "", time.Time{}, err
	}
	latest, err := k.nonces.NonceAt(ctx, k.o.operator, nil)
	if err != nil {
		return "", time.Time{}, err
	}
	if pending > latest {
		return "operator-tx-pending", k.clock().Add(10 * time.Second), nil
	}
	if k.o.indexer == "" {
		return "", time.Time{}, nil
	}
	ticks, err := k.fleetTicks(ctx)
	if err != nil {
		return "", time.Time{}, fmt.Errorf("indexer: %w", err)
	}
	if until, near := tickNear(k.clock(), ticks, k.o.guard); near {
		return "fleet-tick-near", until, nil
	}
	return "", time.Time{}, nil
}

// tickNear reports whether now is within guard of any tick, and the time to wait until.
func tickNear(now time.Time, ticks []time.Time, guard time.Duration) (time.Time, bool) {
	for _, t := range ticks {
		if now.After(t.Add(-guard)) && now.Before(t.Add(guard)) {
			return t.Add(guard + time.Second), true
		}
	}
	return time.Time{}, false
}

// fleetTicks are the nextCheckAt times the indexer's heartbeats announce for the operator's active vaults.
func (k *keeper) fleetTicks(ctx context.Context) ([]time.Time, error) {
	var vaults struct {
		Items []struct {
			Address common.Address `json:"address"`
		} `json:"items"`
	}
	base := strings.TrimRight(k.o.indexer, "/")
	if err := getJSON(ctx, base+"/v1/operators/"+k.o.operator.Hex()+"/vaults?active=true", &vaults); err != nil {
		return nil, err
	}
	var out []time.Time
	for _, v := range vaults.Items {
		var hb struct {
			Liveness struct {
				NextCheckAt string `json:"nextCheckAt"`
			} `json:"liveness"`
		}
		if err := getJSON(ctx, base+"/v1/vaults/"+v.Address.Hex()+"/heartbeat", &hb); err != nil {
			continue // a vault without a hosted plan has no heartbeat
		}
		if s, err := strconv.ParseInt(hb.Liveness.NextCheckAt, 10, 64); err == nil && s > 0 {
			out = append(out, time.Unix(s, 0))
		}
	}
	return out, nil
}

func getJSON(ctx context.Context, url string, v any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	c := &http.Client{Timeout: 10 * time.Second}
	res, err := c.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s: %s", url, res.Status)
	}
	return json.NewDecoder(http.MaxBytesReader(nil, res.Body, 1<<20)).Decode(v)
}

// send signs an EIP-1559 transaction from the keeper, sends it, and waits for a successful receipt. It returns the
// ETH the keeper spent, read as its balance difference so an L2's L1 data fee is included (zero if not measurable).
// beforeBroadcast, when set, runs with the signed transaction's hash and nonce just before it is broadcast; its error
// stops the broadcast. An error wrapping errNotBroadcast means nothing was broadcast; errReverted, that it was mined
// and reverted; any other error after the broadcast leaves the outcome unknown.
func (k *keeper) send(ctx context.Context, to common.Address, data []byte, beforeBroadcast func(common.Hash, uint64) error) (common.Hash, *big.Int, error) {
	before, err := k.ec.BalanceAt(ctx, k.from, nil)
	if err != nil {
		return common.Hash{}, new(big.Int), notBroadcast(err)
	}
	h, err := k.sendTx(ctx, to, data, beforeBroadcast)
	if h == (common.Hash{}) {
		return h, new(big.Int), err
	}
	spent := new(big.Int)
	if r, rerr := k.ec.TransactionReceipt(ctx, h); rerr == nil && r.BlockNumber != nil {
		if after, berr := k.ec.BalanceAt(ctx, k.from, r.BlockNumber); berr == nil {
			if prev, perr := k.ec.BalanceAt(ctx, k.from, new(big.Int).Sub(r.BlockNumber, big.NewInt(1))); perr == nil && prev.Cmp(after) > 0 {
				spent.Sub(prev, after)
			} else if before.Cmp(after) > 0 {
				spent.Sub(before, after)
			}
		}
	}
	return h, spent, err
}

// signTx builds and signs a transaction from the keeper at its pending nonce, within the fee cap and its gas balance.
func (k *keeper) signTx(ctx context.Context, to common.Address, data []byte) (*types.Transaction, error) {
	nonce, err := k.ec.PendingNonceAt(ctx, k.from)
	if err != nil {
		return nil, err
	}
	head, err := k.ec.HeaderByNumber(ctx, nil)
	if err != nil {
		return nil, err
	}
	tip, err := k.ec.SuggestGasTipCap(ctx)
	if err != nil {
		return nil, err
	}
	maxFee := new(big.Int).Add(new(big.Int).Mul(head.BaseFee, big.NewInt(2)), tip)
	if maxFee.Cmp(k.o.maxFeeWei) > 0 {
		return nil, fmt.Errorf("gas price %s wei above the %s wei cap", maxFee, k.o.maxFeeWei)
	}
	gas, err := k.ec.EstimateGas(ctx, ethereum.CallMsg{From: k.from, To: &to, Data: data})
	if err != nil {
		return nil, fmt.Errorf("estimate: %w", err)
	}
	gas = gas * 13 / 10
	bal, err := k.ec.BalanceAt(ctx, k.from, nil)
	if err != nil {
		return nil, err
	}
	if need := new(big.Int).Mul(maxFee, new(big.Int).SetUint64(gas)); bal.Cmp(need) < 0 {
		return nil, fmt.Errorf("ALERT keeper gas: holds %s wei, needs %s wei", bal, need)
	}
	tx := types.NewTx(&types.DynamicFeeTx{ChainID: k.chain, Nonce: nonce, GasTipCap: tip, GasFeeCap: maxFee, Gas: gas, To: &to, Data: data})
	return types.SignTx(tx, types.LatestSignerForChainID(k.chain), k.key)
}

func (k *keeper) sendTx(ctx context.Context, to common.Address, data []byte, beforeBroadcast func(common.Hash, uint64) error) (common.Hash, error) {
	signed, err := k.signTx(ctx, to, data)
	if err != nil {
		return common.Hash{}, notBroadcast(err)
	}
	if beforeBroadcast != nil {
		if err := beforeBroadcast(signed.Hash(), signed.Nonce()); err != nil {
			return common.Hash{}, notBroadcast(fmt.Errorf("record %s before broadcast: %w", signed.Hash().Hex(), err))
		}
	}
	// An error here is ambiguous: the node may have taken the transaction anyway.
	if err := k.ec.SendTransaction(ctx, signed); err != nil {
		return common.Hash{}, err
	}
	h := signed.Hash()
	wait, cancel := context.WithTimeout(ctx, k.o.receiptWait)
	defer cancel()
	for {
		r, err := k.ec.TransactionReceipt(wait, h)
		if err == nil {
			if r.Status != types.ReceiptStatusSuccessful {
				return h, fmt.Errorf("tx %s %w", h.Hex(), errReverted)
			}
			return h, nil
		}
		select {
		case <-wait.Done():
			return h, fmt.Errorf("no receipt for %s: %w", h.Hex(), wait.Err())
		case <-time.After(2 * time.Second):
		}
	}
}
