import { concatHex, encodeFunctionData, getAddress, maxUint256, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { erc20Abi, frogVaultAbi } from "@/abi";
import { baseSepoliaConfig, hederaTestnetConfig } from "@/config/chains";
import { buildSettingsTransaction } from "@/farmhands/settings/transaction";
import { decodeTransaction, summarizeRoute, transactionFacts, type DecodedCall } from "./decodeCalldata";
import { encodeSingleHop, encodeTokenPair, routeHash } from "./route";
import { encodeGrant, encodeRevoke, encodeSetAdapter, encodeSetTokens } from "./vaultCalls";

const vault: Address = getAddress("0x0e68d916d13aca69f8138c1f234716a6a8a5f74a");
const operator: Address = "0x8959eCE1CC5B6B330598141D82258E96c45Fd05b";
const base = baseSepoliaConfig;
const [bUsdc, bWbtc] = base.tokens.map((t) => t.address);
const baseAdapter = base.adapters[0].address;

const argText = (call: DecodedCall, name: string) => call.args.find((a) => a.name === name)?.text;

describe("decodeTransaction", () => {
  it("decodes a hire multicall into each inner call, with symbols, amounts, bps, dates and the route", () => {
    const route = encodeSingleHop(bUsdc, 500, bWbtc);
    const tx = buildSettingsTransaction(vault, [
      { functionName: "revoke", data: encodeRevoke([3n]) },
      { functionName: "setAdapter", data: encodeSetAdapter(baseAdapter, true) },
      {
        functionName: "setTokens",
        data: encodeSetTokens([
          { token: bUsdc, config: { allowed: true, oracleCheckDisabled: false, feed: base.tokens[0].feed!.address, maxSpreadBps: 100, maxStaleness: 90_000 } },
        ]),
      },
      {
        functionName: "grant",
        data: encodeGrant([{
          operator, adapter: baseAdapter, tokenIn: bUsdc, tokenOut: bWbtc,
          maxAmountPerTrade: 100_000_000n, totalBudget: 500_000_000n, expiry: 1_798_997_788n,
          maxExecutionsPerWindow: 4, windowSeconds: 21_600, routeHashes: [routeHash(route)],
        }]),
      },
    ], { farmhand: "weathervane", schemaVersion: 1 });

    const decoded = decodeTransaction({ to: vault, data: tx.data }, { config: base, vault });
    const [top] = decoded.calls;
    expect(top.functionName).toBe("multicall");
    expect(top.signature).toBe("multicall(bytes[])");
    expect(top.targetIsVault).toBe(true);
    expect(top.targetLabel).toBe("your vault");
    expect(top.unknown).toBe(false);
    expect(top.trailing?.settingsHash).toBe(tx.settingsHash);
    expect(top.inner?.map((c) => c.functionName)).toEqual(["revoke", "setAdapter", "setTokens", "grant"]);
    expect(top.inner?.every((c) => c.targetIsVault)).toBe(true);

    const [revoke, setAdapter, setTokens, grant] = top.inner!;
    expect(argText(revoke, "grants")).toBe("#3");
    expect(setAdapter.args[0]).toMatchObject({ name: "adapter", address: baseAdapter, label: base.adapters[0].label });
    expect(argText(setAdapter, "enabled")).toBe("on");
    expect(argText(setTokens, "token")).toContain("tUSDC");
    expect(argText(setTokens, "price check")).toBe("on");
    expect(argText(setTokens, "max spread")).toBe("1%");
    expect(argText(setTokens, "max feed age")).toBe("25h");
    expect(argText(grant, "pair")).toBe("tUSDC → tWBTC");
    expect(argText(grant, "per-trade cap")).toBe("100 tUSDC");
    expect(argText(grant, "total budget")).toBe("500 tUSDC");
    expect(argText(grant, "rate limit")).toBe("4 trades per 6h");
    expect(argText(grant, "expiry")).toBe("2027-01-03T17:36:28Z");
    expect(argText(grant, "route")).toMatch(/^tUSDC → 0\.05% → tWBTC · hash 0x/);
    expect(argText(grant, "operator")).toContain("0x8959…d05b");

    expect(transactionFacts(decoded, "ETH")).toEqual([
      "No token approval.", "No ownership change.", "No value sent.", "Every call goes to your vault.",
    ]);
  });

  it("decodes a revoke and labels a target that is not the vault by its short address", () => {
    const data = encodeRevoke([1n, 2n]);
    const own = decodeTransaction({ to: vault, data }, { config: hederaTestnetConfig, vault }).calls[0];
    expect(own).toMatchObject({ functionName: "revoke", signature: "revoke(uint256[])", targetIsVault: true, unknown: false });
    expect(argText(own, "grants")).toBe("#1, #2");

    const other = getAddress("0x1111111111111111111111111111111111111111");
    const foreign = decodeTransaction({ to: other, data }, { config: hederaTestnetConfig, vault });
    expect(foreign.calls[0]).toMatchObject({ functionName: "revoke", targetIsVault: false, targetLabel: undefined });
    expect(foreign.facts.onlyVault).toBe(false);
  });

  it("decodes setTokens for several tokens, including a removed one", () => {
    const [hUsdc, hWbtc] = hederaTestnetConfig.tokens;
    const data = encodeSetTokens([
      { token: hUsdc.address, config: { allowed: true, oracleCheckDisabled: false, feed: hUsdc.feed!.address, maxSpreadBps: 50, maxStaleness: 3600 } },
      { token: hWbtc.address, config: { allowed: false, oracleCheckDisabled: false, feed: "0x0000000000000000000000000000000000000000", maxSpreadBps: 0, maxStaleness: 0 } },
    ]);
    const call = decodeTransaction({ to: vault, data }, { config: hederaTestnetConfig, vault }).calls[0];
    expect(call.signature).toBe("setTokens((address,(bool,bool,address,uint16,uint32))[])");
    expect(argText(call, "token 1 token")).toContain("tUSDC");
    expect(argText(call, "token 1 max spread")).toBe("0.5%");
    expect(argText(call, "token 1 max feed age")).toBe("1h");
    expect(call.args.find((a) => a.name === "token 1 feed")?.label).toBe(hUsdc.feed!.description);
    expect(argText(call, "token 2 token")).toMatch(/^tWBTC · removed/);
  });

  it("shows an unknown selector as an unknown call and never guesses", () => {
    const decoded = decodeTransaction({ to: vault, data: "0xdeadbeef0000000000000000000000000000000000000000000000000000000000000001" }, { config: base, vault });
    const [call] = decoded.calls;
    expect(call.unknown).toBe(true);
    expect(call.functionName).toBeUndefined();
    expect(call.selector).toBe("0xdeadbeef");
    expect(decoded.facts.unknownCalls).toBe(1);
    expect(transactionFacts(decoded, "ETH")[0]).toBe("1 call could not be decoded. Check the raw bytes.");
  });

  it("flags an unknown inner call of a multicall and extra bytes after an inner call", () => {
    const good = encodeRevoke([1n]);
    const data = encodeFunctionData({ abi: frogVaultAbi, functionName: "multicall", args: [[good, "0x12345678", concatHex([good, "0xff"])]] });
    const [top] = decodeTransaction({ to: vault, data }, { config: base, vault }).calls;
    expect(top.inner?.map((c) => c.unknown)).toEqual([false, true, true]);
    expect(top.inner?.[2].notes).toContain("Extra bytes follow this call.");
  });

  it("decodes ERC-20 calls with the token's decimals and flags an unlimited approval", () => {
    const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [vault, 12_500_000n] });
    const t = decodeTransaction({ to: bUsdc, data: transfer }, { config: base, vault }).calls[0];
    expect(t.targetLabel).toBe("tUSDC");
    expect(argText(t, "amount")).toBe("12.5 tUSDC");
    expect(t.args[0].label).toBe("your vault");

    const approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [operator, maxUint256] });
    const a = decodeTransaction({ to: bUsdc, data: approve }, { config: base, vault });
    expect(a.calls[0].notes).toContain("Unlimited approval.");
    expect(a.facts.approvals).toBe(1);
  });

  it("decodes an ownerExecute into its inner calls on other targets", () => {
    const inner = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [operator, 5n] });
    const data = encodeFunctionData({ abi: frogVaultAbi, functionName: "ownerExecute", args: [[{ target: bUsdc, value: 0n, data: inner }]] });
    const decoded = decodeTransaction({ to: vault, data }, { config: base, vault });
    expect(decoded.calls[0].inner?.[0]).toMatchObject({ functionName: "approve", targetLabel: "tUSDC", targetIsVault: false });
    expect(decoded.facts.onlyVault).toBe(false);
  });
});

describe("summarizeRoute", () => {
  it("reads v3 paths, token pairs and execute routes", () => {
    const ctx = { config: base };
    expect(summarizeRoute(ctx, encodeSingleHop(bUsdc, 500, bWbtc))).toBe("tUSDC → 0.05% → tWBTC");
    expect(summarizeRoute(ctx, encodeSingleHop(bUsdc, 3000, bWbtc))).toBe("tUSDC → 0.3% → tWBTC");
    const [hUsdc, hWbtc] = hederaTestnetConfig.tokens.map((t) => t.address);
    expect(summarizeRoute({ config: hederaTestnetConfig }, encodeTokenPair(hUsdc, hWbtc))).toBe("tUSDC → tWBTC");
    expect(summarizeRoute(ctx, "0x1234")).toBeUndefined();

    const data = encodeFunctionData({
      abi: frogVaultAbi, functionName: "execute",
      args: [1n, 10_000_000n, 0n, encodeTokenPair(hUsdc, hWbtc), 1_900_000_000n],
    });
    const call = decodeTransaction({ to: vault, data }, { config: hederaTestnetConfig, vault }).calls[0];
    expect(argText(call, "amount in")).toBe("10 tUSDC");
    expect(argText(call, "minimum out")).toBe("0 tWBTC");
    expect(argText(call, "route")).toBe("tUSDC → tWBTC");
    expect(argText(call, "deadline")).toBe("2030-03-17T17:46:40Z");
  });
});
