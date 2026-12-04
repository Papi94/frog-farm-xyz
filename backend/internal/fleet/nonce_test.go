package fleet

import (
	"context"
	"errors"
	"math/big"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
)

// rpcAnswer is a JSON-RPC error answer, as ethclient returns for a node's refusal.
type rpcAnswer struct{ msg string }

func (e rpcAnswer) Error() string  { return e.msg }
func (e rpcAnswer) ErrorCode() int { return -32000 }

type failingSend struct {
	Backend
	err error
}

func (f *failingSend) SendTransaction(context.Context, *types.Transaction) error { return f.err }

// An ambiguous send error (a timeout or a dropped connection: the node may hold the transaction) advances the nonce
// hint like an accepted send, so a relay whose pending nonce omits it cannot hand the nonce out again. A JSON-RPC
// refusal leaves the hint alone, except "already known", which means the node holds it.
func TestNonceManagerAmbiguousSend(t *testing.T) {
	w := newWorld(t)
	signer := exec.NewKeySigner(w.key, big.NewInt(296))
	ctx := context.Background()
	for _, tc := range []struct {
		name    string
		err     error
		advance bool
	}{
		{"timeout", context.DeadlineExceeded, true},
		{"transport", errors.New("write tcp: connection reset by peer"), true},
		{"wrapped rejection", errors.Join(errors.New("send"), rpcAnswer{"insufficient funds for gas * price + value"}), false},
		{"rejection", rpcAnswer{"nonce too low"}, false},
		{"already known", rpcAnswer{"already known"}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fs := &failingSend{Backend: w.c, err: tc.err}
			nm := NewNonceManager(fs, w.op, time.Minute, func() time.Time { return now })
			tx, err := signer.SignTx(newTx(0))
			if err != nil {
				t.Fatal(err)
			}
			if err := nm.SendTransaction(ctx, tx); !errors.Is(err, tc.err) {
				t.Fatalf("send error not returned: %v", err)
			}
			n, _ := nm.PendingNonceAt(ctx, w.op)
			if want := map[bool]uint64{true: 1, false: 0}[tc.advance]; n != want {
				t.Fatalf("next nonce %d, want %d", n, want)
			}
		})
	}
}
