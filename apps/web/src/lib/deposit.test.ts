import { decodeFunctionData, encodeFunctionResult, type Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import { erc20Abi } from "@/abi";
import { formatNativeValue } from "./format";
import { buildDeposit, readDepositToken, simulateDeposit } from "./deposit";

const vault: Address = "0x4444444444444444444444444444444444444444";
const account: Address = "0x1111111111111111111111111111111111111111";
const token: Address = "0x2222222222222222222222222222222222222222";
const asset = { kind: "erc20" as const, address: token, symbol: "USDC", decimals: 6, allowed: true };
const input = { vault, account, asset, amount: "5.000001", chainId: 84532 };

describe("deposit builder and simulation", () => {
  it("binds an exact ERC-20 transfer to the reviewed vault and amount", () => {
    const preview = buildDeposit(input);
    expect(preview).toMatchObject({ vault, account, to: token, value: 0n, amount: 5_000_001n });
    expect(preview.data).toBe(`0xa9059cbb${vault.slice(2).padStart(64, "0")}${"4c4b41".padStart(64, "0")}`);
    expect(decodeFunctionData({ abi: erc20Abi, data: preview.data })).toEqual({ functionName: "transfer", args: [vault, 5_000_001n] });
  });

  it("rejects missing or wrong destinations, non-whitelisted tokens, and invalid amounts", () => {
    expect(() => buildDeposit({ ...input, vault: "0x0000000000000000000000000000000000000000" })).toThrow(/non-zero/);
    expect(() => buildDeposit({ ...input, asset: { ...asset, address: vault } })).toThrow(/cannot be the vault/);
    expect(() => buildDeposit({ ...input, asset: { ...asset, allowed: false } })).toThrow(/whitelist/);
    for (const amount of ["0", "-1", "0.0000001", "1e3", "9".repeat(100)]) {
      expect(() => buildDeposit({ ...input, amount })).toThrow(/positive amount/);
    }
  });

  it("deposits native value into the payable vault and rejects sub-tinybar HBAR", () => {
    const native = { ...input, asset: { kind: "native" as const, symbol: "HBAR", decimals: 18 }, chainId: 296 };
    expect(buildDeposit({ ...native, amount: "0.00000001" })).toMatchObject({ to: vault, data: "0x", value: 10_000_000_000n });
    expect(() => buildDeposit({ ...native, amount: "0.000000001" })).toThrow(/8 decimal places/);
    expect(buildDeposit({ ...native, chainId: 84532, amount: "0.000000000000000001" })).toMatchObject({ to: vault, data: "0x", value: 1n });
  });

  it("reads token metadata only after a live whitelist check", async () => {
    const readContract = vi.fn()
      .mockResolvedValueOnce({ allowed: false })
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce(6)
      .mockResolvedValueOnce("USDC");
    await expect(readDepositToken({ readContract }, vault, token)).rejects.toThrow(/whitelist/);
    expect(readContract).toHaveBeenCalledTimes(1);
    await expect(readDepositToken({ readContract }, vault, token)).resolves.toEqual(asset);
    expect(readContract.mock.calls[1][0]).toMatchObject({ address: vault, functionName: "getToken", args: [token] });
  });

  it("uses exact request bytes, detects false transfer returns and refuses a removed token", async () => {
    const preview = buildDeposit(input);
    const readContract = vi.fn()
      .mockResolvedValueOnce(account).mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce(6)
      .mockResolvedValueOnce(account).mockResolvedValueOnce({ allowed: false });
    const call = vi.fn().mockResolvedValue({
      data: encodeFunctionResult({ abi: erc20Abi, functionName: "transfer", result: false }),
    });
    const client = { readContract, call };
    await expect(simulateDeposit(client, { ...preview, to: account })).rejects.toThrow(/does not match/);
    await expect(simulateDeposit(client, preview)).rejects.toThrow(/returned false/);
    expect(call).toHaveBeenCalledWith({ account, to: token, data: preview.data, value: undefined });
    await expect(simulateDeposit(client, preview)).rejects.toThrow(/whitelist/);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("simulates a native transfer with its value and refuses a former owner", async () => {
    const preview = buildDeposit({ ...input, asset: { kind: "native", decimals: 18, symbol: "ETH" }, amount: "0.01" });
    const readContract = vi.fn().mockResolvedValueOnce(account).mockResolvedValueOnce(token);
    const call = vi.fn().mockResolvedValue({ data: undefined });
    await expect(simulateDeposit({ readContract, call }, preview)).resolves.toBeUndefined();
    await expect(simulateDeposit({ readContract, call }, preview)).rejects.toThrow(/no longer owns/);
    expect(call).toHaveBeenCalledExactlyOnceWith({ account, to: vault, data: "0x", value: 10_000_000_000_000_000n });
  });

  it("allows depositing a chain-configured token before vault whitelisting while still refusing unconfigured addresses", async () => {
    const configuredAsset = { ...asset, allowed: false, configured: true };
    const preview = buildDeposit({ ...input, asset: configuredAsset });
    expect(preview.to).toBe(token);
    expect(preview.amount).toBe(5_000_001n);

    const readContract = vi.fn()
      .mockResolvedValueOnce({ allowed: false })
      .mockResolvedValueOnce(6)
      .mockResolvedValueOnce("USDC")
      .mockResolvedValueOnce(account)
      .mockResolvedValueOnce(6);
    const call = vi.fn().mockResolvedValue({ data: undefined });

    await expect(readDepositToken({ readContract }, vault, token, [token])).resolves.toEqual(configuredAsset);
    await expect(simulateDeposit({ readContract, call }, preview, [token])).resolves.toBeUndefined();

    const unconfiguredClient = {
      readContract: vi.fn().mockResolvedValueOnce(account).mockResolvedValueOnce({ allowed: false }),
      call: vi.fn(),
    };
    await expect(simulateDeposit(unconfiguredClient, preview, [])).rejects.toThrow(/whitelist/);
    expect(unconfiguredClient.call).not.toHaveBeenCalled();
  });
});


it("formats the native review value and its exact RPC denomination", () => {
  expect(formatNativeValue(500_000_000_000_000_000n, { symbol: "HBAR", decimals: 18 }))
    .toBe("0.5 HBAR (500000000000000000 weibars)");
  expect(formatNativeValue(1n, { symbol: "ETH", decimals: 18 })).toBe("0.000000000000000001 ETH (1 wei)");
});
