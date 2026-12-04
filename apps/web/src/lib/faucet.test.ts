import { BaseError, RawContractError, decodeFunctionData, encodeErrorResult, type Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import { erc20Abi, testnetFaucetAbi } from "@/abi";
import { baseConfig, hederaConfig, hederaTestnetConfig, type ChainConfig } from "@/config/chains";
import {
  buildFaucetClaim, faucetAddress, faucetClaimState, faucetErrorMessage, formatPayout, readFaucetStatus,
  type FaucetReads,
} from "./faucet";

const FAUCET: Address = "0x5555555555555555555555555555555555555555";
const ACCOUNT: Address = "0x1111111111111111111111111111111111111111";
const DAY = 86_400n;
const config: ChainConfig = { ...hederaTestnetConfig, faucet: FAUCET };
const [tUSDC, tWBTC] = hederaTestnetConfig.tokens;

function reads(overrides: Partial<FaucetReads> = {}): FaucetReads {
  return {
    paused: false,
    lastClaim: 0n,
    cooldownSeconds: DAY,
    payouts: [
      { token: tUSDC.address, amount: 1_000_000_000n, balance: 1_000_000_000_000n, info: tUSDC },
      { token: tWBTC.address, amount: 1_000_000n, balance: 1_000_000_000n, info: tWBTC },
    ],
    ...overrides,
  };
}

describe("faucet config and claim call", () => {
  it("builds exactly TestnetFaucet.claim() to the configured faucet with no value", () => {
    const call = buildFaucetClaim(config);
    expect(call).toEqual({ chainId: 296, to: FAUCET, data: "0x4e71d92d", value: 0n });
    expect(decodeFunctionData({ abi: testnetFaucetAbi, data: call.data })).toEqual({ functionName: "claim", args: undefined });
  });

  it("has no faucet on mainnets, even if one is set, and refuses to build a claim there", () => {
    for (const mainnet of [baseConfig, hederaConfig]) {
      expect(mainnet.faucet).toBeUndefined();
      expect(faucetAddress({ ...mainnet, faucet: FAUCET })).toBeUndefined();
      expect(() => buildFaucetClaim({ ...mainnet, faucet: FAUCET })).toThrow(/No test token faucet/);
    }
    expect(() => buildFaucetClaim({ ...hederaTestnetConfig, faucet: undefined })).toThrow(/No test token faucet/);
  });
});

describe("faucet claim state", () => {
  it("is ready for a first claim and reports no next claim time", () => {
    expect(faucetClaimState(reads(), 1_800_000_000n)).toEqual({ nextClaimAt: 0n, state: { status: "ready" } });
  });

  it("holds the 24 hour cooldown to the second", () => {
    const last = 1_800_000_000n;
    const r = reads({ lastClaim: last });
    expect(faucetClaimState(r, last + DAY - 1n)).toEqual({
      nextClaimAt: last + DAY,
      state: { status: "cooldown", nextClaimAt: last + DAY, secondsLeft: 1n },
    });
    expect(faucetClaimState(r, last + DAY).state).toEqual({ status: "ready" });
  });

  it("checks pause first, then cooldown, then each token's balance", () => {
    expect(faucetClaimState(reads({ paused: true, lastClaim: 10n }), 11n).state).toEqual({ status: "paused" });
    const short = reads();
    const wbtc = { ...short.payouts[1], balance: short.payouts[1].amount - 1n };
    const empty = reads({ payouts: [short.payouts[0], wbtc] });
    expect(faucetClaimState(empty, 1n).state).toEqual({ status: "empty", payout: wbtc });
    expect(faucetClaimState({ ...empty, lastClaim: 1n }, 2n).state.status).toBe("cooldown");
    // A token paid out in zero amount never blocks a claim.
    const zero = reads({ payouts: [short.payouts[0], { ...wbtc, amount: 0n, balance: 0n }] });
    expect(faucetClaimState(zero, 1n).state).toEqual({ status: "ready" });
  });

  it("formats payouts with the configured token's decimals", () => {
    expect(reads().payouts.map(formatPayout)).toEqual(["1000 tUSDC", "0.01 tWBTC"]);
    expect(formatPayout({ token: FAUCET, amount: 5n, balance: 0n })).toBe("5 (decimals unknown)");
  });
});

describe("faucet reads", () => {
  it("reads the account's last claim, payouts, and faucet balances from the contract", async () => {
    const values: Record<string, unknown> = {
      paused: false, lastClaim: 1_800_000_000n, COOLDOWN: DAY,
      tokenA: tUSDC.address, tokenB: tWBTC.address, amountA: 1_000_000_000n, amountB: 1_000_000n,
    };
    const readContract = vi.fn(async ({ abi, address, functionName, args }: {
      abi: unknown; address: Address; functionName: string; args?: readonly unknown[];
    }) => {
      if (abi === erc20Abi) {
        expect(args).toEqual([FAUCET]);
        return address === tUSDC.address ? 5_000_000_000n : 0n;
      }
      expect(address).toBe(FAUCET);
      if (functionName === "lastClaim") expect(args).toEqual([ACCOUNT]);
      return values[functionName];
    });
    const status = await readFaucetStatus({ readContract } as never, config, ACCOUNT, 1_800_000_000n + DAY);
    expect(readContract).toHaveBeenCalledTimes(9);
    expect(status).toMatchObject({
      faucet: FAUCET, account: ACCOUNT, paused: false, lastClaim: 1_800_000_000n, cooldownSeconds: DAY,
      nextClaimAt: 1_800_000_000n + DAY,
    });
    expect(status.payouts.map(({ token, amount, balance, info }) => [token, amount, balance, info?.symbol])).toEqual([
      [tUSDC.address, 1_000_000_000n, 5_000_000_000n, "tUSDC"],
      [tWBTC.address, 1_000_000n, 0n, "tWBTC"],
    ]);
    expect(status.state).toEqual({ status: "empty", payout: status.payouts[1] });
  });

  it("refuses to read where no faucet is configured", async () => {
    const readContract = vi.fn();
    await expect(readFaucetStatus({ readContract } as never, hederaConfig, ACCOUNT)).rejects.toThrow(/No test token faucet/);
    expect(readContract).not.toHaveBeenCalled();
  });
});

describe("faucet errors", () => {
  const wrap = (data: `0x${string}`) => new BaseError("call failed", { cause: new RawContractError({ data }) });

  it("explains cooldown, pause, and empty reverts", () => {
    const tooSoon = encodeErrorResult({ abi: testnetFaucetAbi, errorName: "ClaimTooSoon", args: [1_800_086_400n] });
    expect(faucetErrorMessage(wrap(tooSoon))).toBe(
      "This wallet already claimed test tokens. It can claim again after 2027-01-16T08:00:00Z.",
    );
    const paused = encodeErrorResult({ abi: testnetFaucetAbi, errorName: "EnforcedPause" });
    expect(faucetErrorMessage(wrap(paused))).toBe("The faucet is paused. Try again later.");
    const empty = encodeErrorResult({
      abi: testnetFaucetAbi, errorName: "FaucetEmpty", args: [tWBTC.address, 0n, 1_000_000n],
    });
    expect(faucetErrorMessage(wrap(empty), config)).toBe("The faucet is out of tWBTC. Try again later.");
    expect(faucetErrorMessage(wrap(empty))).toBe(`The faucet is out of ${tWBTC.address}. Try again later.`);
  });

  it("returns undefined for unrelated errors", () => {
    expect(faucetErrorMessage(new Error("user rejected"))).toBeUndefined();
    expect(faucetErrorMessage(wrap("0xdeadbeef"))).toBeUndefined();
  });
});
