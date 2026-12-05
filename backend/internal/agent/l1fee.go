package agent

import (
	"context"
	"encoding/binary"
	"math"
	"math/big"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
)

// HoldL1FeeUnavailable: the chain is an OP-stack L2 whose L1 data fee the agent must budget, and the fee could not be
// estimated: no oracle is pinned, the GasPriceOracle call failed, or it returned empty, malformed, or zero data. The
// agent does not sign a transaction whose full cost it cannot bound.
const HoldL1FeeUnavailable = "l1-fee-unavailable"

// OPStackGasPriceOracle is the OP-stack GasPriceOracle predeploy, the same address on every OP-stack chain.
var OPStackGasPriceOracle = common.HexToAddress("0x420000000000000000000000000000000000000F")

// getL1FeeSelector is the 4-byte selector of GasPriceOracle.getL1Fee(bytes), 0x49948e0e.
var getL1FeeSelector = crypto.Keccak256([]byte("getL1Fee(bytes)"))[:4]

// L1 data fee margin: the oracle's answer times L1FeeMarginNum / L1FeeMarginDen, rounded up. The oracle prices the
// bytes at the L1 base fee and blob base fee of the latest L2 block, but the sequencer charges the fee at inclusion,
// after the L1Block attributes may have moved; the 25% covers that drift. The signature is already covered by the
// oracle itself: getL1Fee takes the unsigned transaction and adds 68 bytes for the signature (68 × 16 gas before
// Fjord, 68 bytes to the compressed size since Fjord). The agent also serializes the nonce as the widest possible
// value and the empty signature as three RLP zero bytes, so the bytes priced are never fewer than the ones sent.
const (
	L1FeeMarginNum = 125
	L1FeeMarginDen = 100
)

// packGetL1Fee is the ABI call data of getL1Fee(bytes): the selector, the offset of the bytes (32), their length,
// and the bytes right-padded to a 32-byte multiple.
func packGetL1Fee(tx []byte) []byte {
	padded := (len(tx) + 31) / 32 * 32
	out := make([]byte, 4+32+32+padded)
	copy(out, getL1FeeSelector)
	out[4+31] = 32
	binary.BigEndian.PutUint64(out[4+32+24:], uint64(len(tx)))
	copy(out[4+64:], tx)
	return out
}

// unsignedExecuteTx is the execute transaction the agent would sign, with the nonce it does not yet know.
func (a *Agent) unsignedExecuteTx(nonce uint64, msg ethereum.CallMsg, price, tip *big.Int) *types.Transaction {
	chainID := new(big.Int).SetUint64(a.o.Chain.ChainID)
	if a.o.Chain.FeeMode == FeeModeLegacy {
		return types.NewTx(&types.LegacyTx{Nonce: nonce, GasPrice: price, Gas: msg.Gas, To: msg.To, Value: new(big.Int), Data: msg.Data})
	}
	if tip == nil {
		tip = new(big.Int)
	}
	return types.NewTx(&types.DynamicFeeTx{ChainID: chainID, Nonce: nonce, GasTipCap: tip, GasFeeCap: price, Gas: msg.Gas,
		To: msg.To, Value: new(big.Int), Data: msg.Data})
}

// l1Fee estimates the L1 data fee of the execute on an OP-stack chain, with the margin: an eth_call at latest to the
// pinned GasPriceOracle's getL1Fee with the unsigned transaction. It returns nil and no hold on a chain with no L1
// data fee, and HoldL1FeeUnavailable when the fee is due but cannot be estimated. It runs before anything is signed
// or sent.
func (a *Agent) l1Fee(ctx context.Context, c FeeCap, msg ethereum.CallMsg, price, tip *big.Int) (*big.Int, string) {
	if !c.L1DataFee {
		return nil, ""
	}
	if c.L1FeeOracle == (common.Address{}) {
		return nil, HoldL1FeeUnavailable
	}
	raw, err := a.unsignedExecuteTx(math.MaxUint64, msg, price, tip).MarshalBinary()
	if err != nil {
		return nil, HoldL1FeeUnavailable
	}
	oracle := c.L1FeeOracle
	out, err := a.o.RPC.CallContract(ctx, ethereum.CallMsg{To: &oracle, Data: packGetL1Fee(raw)}, nil)
	if err != nil || len(out) != 32 {
		return nil, HoldL1FeeUnavailable
	}
	fee := new(big.Int).SetBytes(out)
	if fee.Sign() == 0 {
		return nil, HoldL1FeeUnavailable
	}
	fee.Mul(fee, big.NewInt(L1FeeMarginNum))
	fee.Add(fee, big.NewInt(L1FeeMarginDen-1))
	return fee.Div(fee, big.NewInt(L1FeeMarginDen)), ""
}
