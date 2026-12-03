import type { Hex, TransactionReceipt } from "viem";
import { describe, expect, it } from "vitest";
import { executeTx, wasSubmitted, type TxState } from "./tx";

const HASH: Hex = "0x1111111111111111111111111111111111111111111111111111111111111111";
const receipt = (status: "success" | "reverted") => ({ status, transactionHash: HASH, logs: [] }) as unknown as TransactionReceipt;

function harness() {
  const states: TxState[] = [];
  return { guard: { current: false }, states, setState: (s: TxState) => void states.push(s) };
}

describe("executeTx", () => {
  it("confirms a mined transaction", async () => {
    const h = harness();
    const outcome = await executeTx({ ...h, send: async () => HASH, wait: async () => receipt("success") });
    expect(outcome.kind).toBe("confirmed");
    expect(wasSubmitted(outcome)).toBe(true);
    expect(h.states.map((s) => s.status)).toEqual(["signing", "pending", "confirmed"]);
    expect(h.guard.current).toBe(false);
  });

  it("treats a wallet rejection as not sent, so the prepared batch stays signable", async () => {
    const h = harness();
    const outcome = await executeTx({
      ...h,
      send: async () => {
        throw new Error("User rejected the request.");
      },
      wait: async () => receipt("success"),
    });
    expect(outcome).toEqual({ kind: "not-sent" });
    expect(wasSubmitted(outcome)).toBe(false);
    expect(h.states.at(-1)).toEqual({ status: "failed", error: "User rejected the request." });
  });

  it("marks a sent transaction without a receipt as submitted so it cannot be re-signed blindly", async () => {
    const h = harness();
    const outcome = await executeTx({
      ...h,
      send: async () => HASH,
      wait: async () => {
        throw new Error("Timed out while waiting for transaction.");
      },
    });
    expect(outcome).toEqual({ kind: "unconfirmed", hash: HASH, error: "Timed out while waiting for transaction." });
    expect(wasSubmitted(outcome)).toBe(true);
    expect(h.states.at(-1)?.status).toBe("unconfirmed");
  });

  it("reports a reverted receipt as submitted", async () => {
    const h = harness();
    const outcome = await executeTx({ ...h, send: async () => HASH, wait: async () => receipt("reverted") });
    expect(outcome.kind).toBe("reverted");
    expect(wasSubmitted(outcome)).toBe(true);
    expect(h.states.at(-1)).toEqual({ status: "failed", hash: HASH, error: "Transaction reverted." });
  });

  it("refuses a second request while one is in flight", async () => {
    const h = harness();
    let sends = 0;
    let release: (r: TransactionReceipt) => void = () => {};
    const gate = new Promise<TransactionReceipt>((resolve) => (release = resolve));
    const first = executeTx({
      ...h,
      send: async () => {
        sends++;
        return HASH;
      },
      wait: () => gate,
    });
    const second = await executeTx({
      ...h,
      send: async () => {
        sends++;
        return HASH;
      },
      wait: async () => receipt("success"),
    });
    expect(second).toEqual({ kind: "not-sent" });
    release(receipt("success"));
    expect((await first).kind).toBe("confirmed");
    expect(sends).toBe(1);
    expect(h.guard.current).toBe(false);
  });
});
