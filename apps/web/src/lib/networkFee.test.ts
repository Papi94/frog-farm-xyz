import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { estimateNetworkFee, formatEstimatedFee } from "./networkFee";

const ACCOUNT = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9" as Address;
const VAULT = "0xc9Ba16C1BE988E2D541948dcc09f68B096872E25" as Address;

describe("networkFee estimation and formatting", () => {
  it("formats both tiny L2 ETH fees and Hedera HBAR fees legibly", () => {
    expect(formatEstimatedFee(21_000_000_000_000n, { symbol: "ETH", decimals: 18 })).toBe("0.000021 ETH");
    expect(formatEstimatedFee(466_000_000_000_000_000n, { symbol: "HBAR", decimals: 18 })).toBe("0.466 HBAR");
    expect(formatEstimatedFee(5_040_000_000_000_000_000n, { symbol: "HBAR", decimals: 18 })).toBe("5.04 HBAR");
    expect(formatEstimatedFee(100n, { symbol: "ETH", decimals: 18 })).toBe("< 0.000001 ETH");
    expect(formatEstimatedFee(0n, { symbol: "HBAR", decimals: 18 })).toBe("0 HBAR");
  });

  it("computes gas * gasPrice when RPC responds and degrades cleanly to undefined on error", async () => {
    const okClient = {
      estimateGas: async () => 100_000n,
      getGasPrice: async () => 210_000_000n,
    };
    const res = await estimateNetworkFee(
      okClient,
      { account: ACCOUNT, to: VAULT, data: "0x1234" as Hex },
      { symbol: "ETH", decimals: 18 },
    );
    expect(res).toEqual({
      gas: 100_000n,
      gasPrice: 210_000_000n,
      feeWei: 21_000_000_000_000n,
      label: "0.000021 ETH",
    });

    const failingClient = {
      estimateGas: async () => {
        throw new Error("RPC refused");
      },
      getGasPrice: async () => 1n,
    };
    expect(
      await estimateNetworkFee(
        failingClient,
        { account: ACCOUNT, to: VAULT, data: "0x1234" as Hex },
        { symbol: "HBAR", decimals: 18 },
      ),
    ).toBeUndefined();
  });
});
