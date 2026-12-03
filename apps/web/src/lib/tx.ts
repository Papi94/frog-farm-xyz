import type { Hex, TransactionReceipt } from "viem";
import { errorMessage } from "./errors";

export type TxState =
  | { status: "idle" }
  | { status: "signing" }
  | { status: "pending"; hash: Hex }
  | { status: "confirmed"; hash: Hex }
  | { status: "failed"; hash?: Hex; error: string }
  /** The wallet returned a hash but the receipt could not be read. The transaction may still be mined. */
  | { status: "unconfirmed"; hash: Hex; error: string };

/** What happened to one wallet request. */
export type TxOutcome =
  /** Nothing reached the network: a second request while one was in flight, a wallet rejection, or a chain mismatch. */
  | { kind: "not-sent" }
  | { kind: "confirmed"; hash: Hex; receipt: TransactionReceipt }
  | { kind: "reverted"; hash: Hex; receipt: TransactionReceipt }
  /** Sent, but the receipt was not seen (timeout or RPC error). Treat it as possibly executed. */
  | { kind: "unconfirmed"; hash: Hex; error: string };

/**
 * True once the wallet produced a transaction hash. Callers that sign a prepared batch (setup multicall, owner calls)
 * must then discard the prepared batch and require a new preview or simulation: re-signing a batch whose first
 * submission may already be mined would, for example, create duplicate grants with a second independent budget.
 */
export function wasSubmitted(outcome: TxOutcome): boolean {
  return outcome.kind !== "not-sent";
}

/**
 * Sends one transaction and waits for its receipt. `guard` blocks a second request (for example a double click)
 * before React re-renders a disabled button.
 */
export async function executeTx(opts: {
  guard: { current: boolean };
  send: () => Promise<Hex>;
  wait: (hash: Hex) => Promise<TransactionReceipt>;
  setState: (state: TxState) => void;
}): Promise<TxOutcome> {
  const { guard, send, wait, setState } = opts;
  if (guard.current) return { kind: "not-sent" };
  guard.current = true;
  try {
    setState({ status: "signing" });
    let hash: Hex;
    try {
      hash = await send();
    } catch (error) {
      setState({ status: "failed", error: errorMessage(error) });
      return { kind: "not-sent" };
    }
    setState({ status: "pending", hash });
    let receipt: TransactionReceipt;
    try {
      receipt = await wait(hash);
    } catch (error) {
      const message = errorMessage(error);
      setState({ status: "unconfirmed", hash, error: message });
      return { kind: "unconfirmed", hash, error: message };
    }
    if (receipt.status !== "success") {
      setState({ status: "failed", hash, error: "Transaction reverted." });
      return { kind: "reverted", hash, receipt };
    }
    setState({ status: "confirmed", hash });
    return { kind: "confirmed", hash, receipt };
  } finally {
    guard.current = false;
  }
}
