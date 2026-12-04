import { ContractFunctionZeroDataError, keccak256, maxUint256, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { defaultParams, stockTraderV1, validateParams, assertSupportedSchema } from "@/farmhands/schema";
import { scanRanges, type GrantView, type VaultState } from "./chainReads";
import { analyzeOwnerCall, encodeOwnerExecute, parseOwnerCalls } from "./ownerCall";

const VAULT: Address = "0x4444444444444444444444444444444444444444";
const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const OTHER: Address = "0x1111111111111111111111111111111111111111";

describe("scanRanges", () => {
  it("chunks a bounded window ending at the latest block", () => {
    expect(scanRanges(1_000n, { maxScanBlocks: 250n, chunkBlocks: 100n })).toEqual([
      { fromBlock: 751n, toBlock: 850n },
      { fromBlock: 851n, toBlock: 950n },
      { fromBlock: 951n, toBlock: 1_000n },
    ]);
  });

  it("starts at the deploy block when it is inside the window", () => {
    expect(scanRanges(1_000n, { startBlock: 990n, maxScanBlocks: 250n, chunkBlocks: 100n })).toEqual([
      { fromBlock: 990n, toBlock: 1_000n },
    ]);
    expect(scanRanges(50n, { maxScanBlocks: 250n, chunkBlocks: 100n })).toEqual([{ fromBlock: 0n, toBlock: 50n }]);
  });
});

describe("owner calls", () => {
  const transfer =
    "0xa9059cbb0000000000000000000000001111111111111111111111111111111111111111000000000000000000000000000000000000000000000000000000000000000a";

  it("parses rows and encodes ownerExecute like cast", () => {
    const { calls, errors } = parseOwnerCalls([
      { target: USDC, value: "0", data: transfer },
      { target: OTHER.toLowerCase(), value: "5", data: "" },
    ]);
    expect(errors).toEqual([]);
    expect(calls[1]).toEqual({ target: OTHER, value: 5n, data: "0x" });
    expect(keccak256(encodeOwnerExecute(calls))).toBe(
      "0x31bb800734b1ece5d0295c0484dbf5c6d663ba77f50a72a412ffec12cfa3d8c5",
    );
  });

  it("rejects malformed rows", () => {
    const { errors, fieldErrors } = parseOwnerCalls([
      { target: "0x0000000000000000000000000000000000000000", value: "1.5", data: "0xabc" },
      { target: USDC, value: "0", data: "0x1234" },
    ]);
    expect(errors).toEqual([
      "Call 1: target must be a non-zero address.",
      "Call 1: value must be a whole number of wei.",
      "Call 1: calldata must be 0x-prefixed hex bytes.",
      "Call 2: calldata shorter than a 4-byte selector.",
    ]);
    expect(fieldErrors).toEqual([
      {
        target: "target must be a non-zero address.",
        value: "value must be a whole number of wei.",
        data: "calldata must be 0x-prefixed hex bytes.",
      },
      { data: "calldata shorter than a 4-byte selector." },
    ]);
  });

  it("flags transfers out, unlimited approvals, unknown selectors, and native value", () => {
    const t = analyzeOwnerCall({ target: USDC, value: 0n, data: transfer }, VAULT);
    expect(t.decoded).toBe(`ERC-20 transfer(to=${OTHER}, amount=10)`);
    expect(t.warnings).toEqual([`Transfers tokens out of the vault to ${OTHER}.`]);

    const approveData = `0x095ea7b3${OTHER.slice(2).toLowerCase().padStart(64, "0")}${maxUint256.toString(16)}` as const;
    const a = analyzeOwnerCall({ target: USDC, value: 0n, data: approveData }, VAULT);
    expect(a.warnings).toEqual(["Unlimited approval.", `Lets ${OTHER} spend the vault's tokens.`]);

    const u = analyzeOwnerCall({ target: OTHER, value: 10n ** 18n, data: "0xdeadbeef" }, VAULT);
    expect(u.selector).toBe("0xdeadbeef");
    expect(u.warnings).toEqual([
      "Sends 1 native tokens from the vault.",
      "Unknown selector: review the raw calldata and the target contract before signing.",
    ]);
  });

  const vaultWord = VAULT.slice(2).padStart(64, "0");
  const spenderWord = OTHER.slice(2).padStart(64, "0");

  it.each([
    [`0x70a08231${vaultWord}`, `balanceOf(account=${VAULT})`],
    [`0xdd62ed3e${vaultWord}${spenderWord}`, `allowance(owner=${VAULT}, spender=${OTHER})`],
    ["0x313ce567", "decimals()"],
    ["0x95d89b41", "symbol()"],
    ["0x06fdde03", "name()"],
    ["0x18160ddd", "totalSupply()"],
  ] as const)("recognizes the read-only selector %s", (data, description) => {
    expect(analyzeOwnerCall({ target: USDC, value: 0n, data }, VAULT)).toEqual({
      selector: data.slice(0, 10),
      decoded: `ERC-20 ${description} (read-only selector)`,
      readOnly: true,
      warnings: [],
    });
  });

  it("keeps value warnings and treats malformed read calldata as unknown", () => {
    expect(analyzeOwnerCall({ target: USDC, value: 10n ** 18n, data: "0x313ce567" }, VAULT).warnings)
      .toEqual(["Sends 1 native tokens from the vault."]);
    for (const data of ["0x70a08231", "0x313ce56700", `0x70a08231${"ff".repeat(12)}${VAULT.slice(2)}`] as const) {
      const analysis = analyzeOwnerCall({ target: USDC, value: 0n, data }, VAULT);
      expect(analysis.readOnly).toBeUndefined();
      expect(analysis.warnings[0]).toMatch(/Unknown selector/);
    }
  });
});

describe("Farmhand parameter schema", () => {
  const schema = stockTraderV1.schema;

  it("produces valid defaults", () => {
    const values = defaultParams(schema, { stableToken: USDC, stockToken: OTHER });
    expect(validateParams(schema, values)).toEqual({});
    expect(values.riskProfile).toBe("balanced");
  });

  it("rejects out-of-range, unknown, and malformed values", () => {
    const values = { ...defaultParams(schema, { stableToken: USDC, stockToken: "nope" }), maxTradeFractionPct: 0, extra: 1 };
    expect(validateParams(schema, values)).toEqual({
      extra: "Unknown parameter.",
      stockToken: "Has the wrong format.",
      maxTradeFractionPct: "Must be at least 1.",
    });
  });

  it("refuses schemas outside the supported subset", () => {
    expect(() => assertSupportedSchema({ ...schema, additionalProperties: true })).toThrow(/additionalProperties/);
    expect(() =>
      assertSupportedSchema({ ...schema, properties: { x: { type: "array", items: {} } } }),
    ).toThrow(/unsupported type/);
  });
});

describe("describeRevert", () => {
  it("names FrogVault, PriceFloor, and OpenZeppelin errors from revert data", async () => {
    const { BaseError, RawContractError, RpcRequestError, encodeErrorResult } = await import("viem");
    const { frogVaultAbi } = await import("@/abi");
    const { describeRevert } = await import("./revert");

    const stale = encodeErrorResult({ abi: frogVaultAbi, errorName: "StalePrice", args: [USDC] });
    const wrapped = new BaseError("call failed", { cause: new RawContractError({ data: stale }) });
    expect(describeRevert(wrapped)).toBe(
      `StalePrice(${USDC}) [FrogVault]: the Chainlink feed is older than the token's max feed age`,
    );

    const rpc = new RpcRequestError({ body: {}, url: "http://localhost", error: { code: 3, message: "execution reverted", data: "0xd6bda275" } });
    expect(describeRevert(new BaseError("call failed", { cause: rpc }))).toBe("FailedCall() [FrogVault]");

    expect(describeRevert(new Error("plain"))).toBe("plain");
  });

  it("decodes RateLimited with the window reset time", async () => {
    const { encodeErrorResult } = await import("viem");
    const { frogVaultAbi } = await import("@/abi");
    const { decodeRevert, formatRevert } = await import("./revert");
    const data = encodeErrorResult({ abi: frogVaultAbi, errorName: "RateLimited", args: [1_767_225_600n] });
    expect(data.slice(0, 10)).toBe("0xf015865e"); // cast sig "RateLimited(uint256)"
    const decoded = decodeRevert(data);
    expect(decoded?.args).toEqual([1_767_225_600n]);
    expect(formatRevert(decoded!)).toBe(
      "RateLimited(1767225600) [FrogVault]: rate limit reached; the window resets at 2026-01-01T00:00:00Z",
    );
  });

  it("decodes adapter errors and lists every contract that declares a shared error", async () => {
    const { encodeErrorResult } = await import("viem");
    const { oracleSwapAdapterErrorsAbi, uniswapV3AdapterAbi, uniswapV4AdapterAbi } = await import("@/abi");
    const { decodeRevert, formatRevert } = await import("./revert");
    const text = (data: `0x${string}`) => formatRevert(decodeRevert(data)!);

    expect(text(encodeErrorResult({ abi: uniswapV3AdapterAbi, errorName: "PathTokenMismatch" }))).toBe(
      "PathTokenMismatch() [UniswapV3Adapter or GuardedUniswapV3Adapter]",
    );
    expect(text(encodeErrorResult({ abi: uniswapV4AdapterAbi, errorName: "UnexpectedInputDelta", args: [-5n] }))).toBe(
      "UnexpectedInputDelta(-5) [UniswapV4Adapter]",
    );
    expect(text(encodeErrorResult({ abi: uniswapV4AdapterAbi, errorName: "InvalidRoute" }))).toBe(
      "InvalidRoute() [UniswapV4Adapter or OracleSwapAdapter]",
    );
    expect(text(encodeErrorResult({ abi: oracleSwapAdapterErrorsAbi, errorName: "InsufficientInventory", args: [1n, 2n] }))).toBe(
      "InsufficientInventory(1, 2) [OracleSwapAdapter]: the testnet adapter has too little inventory of the output token",
    );
    expect(text(encodeErrorResult({ abi: uniswapV4AdapterAbi, errorName: "InsufficientOutput", args: [1n, 2n] }))).toBe(
      "InsufficientOutput(1, 2) [FrogVault or UniswapV4Adapter or OracleSwapAdapter]: the swap returned less than the enforced minimum output",
    );
    expect(decodeRevert("0xdeadbeef")).toBeUndefined();
  });

  it("keeps the hand-listed OracleSwapAdapter errors in sync with cast sig", async () => {
    const { toFunctionSelector, toFunctionSignature } = await import("viem");
    const { oracleSwapAdapterErrorsAbi } = await import("@/abi");
    // Selectors from `cast sig` for the errors in OracleSwapAdapter.sol (feat/deploy-tooling).
    const selector = (e: (typeof oracleSwapAdapterErrorsAbi)[number]) =>
      toFunctionSelector(toFunctionSignature({ ...e, type: "function", outputs: [], stateMutability: "nonpayable" }));
    expect(oracleSwapAdapterErrorsAbi.map(selector)).toEqual([
      "0xd92e233d", // ZeroAddress()
      "0x1f2a2005", // ZeroAmount()
      "0x201b580a", // SameToken()
      "0x368bf3cc", // SpreadTooHigh(uint16)
      "0x28aabff4", // InvalidMaxStaleness()
      "0x0dcaf86b", // FeedNotSet(address)
      "0x84e505d2", // InvalidRoute()
      "0xff884eb1", // RecipientNotCaller()
      "0x2c19b8b8", // InsufficientOutput(uint256,uint256)
      "0x5d9cb4d0", // InsufficientInventory(uint256,uint256)
      "0x0f8f5f4c", // InputShortfall(uint256,uint256)
    ]);
  });
});

describe("vault origin", () => {
  const FACTORY: Address = "0x9999999999999999999999999999999999999999";
  const LOOKALIKE: Address = "0x5555555555555555555555555555555555555555";

  async function check(opts: {
    code?: `0x${string}`;
    logs?: { address: Address; vault: Address }[];
    factory?: Address;
    // The factory's isVault answer; undefined models a pre-hardening factory without the function.
    isVault?: boolean;
    isVaultError?: Error;
  }) {
    const { baseConfig } = await import("@/config/chains");
    const { verifyVaultOrigin } = await import("./chainReads");
    const requests: { fromBlock: bigint; toBlock: bigint; vault?: string }[] = [];
    const blockNumberArgs: unknown[] = [];
    const isVaultCalls: { address: string; functionName: string; args: readonly unknown[] }[] = [];
    const client = {
      readContract: async (args: { address: string; functionName: string; args: readonly unknown[] }) => {
        isVaultCalls.push({ address: args.address, functionName: args.functionName, args: args.args });
        if (opts.isVaultError) throw opts.isVaultError;
        if (opts.isVault === undefined) throw new ContractFunctionZeroDataError({ functionName: "isVault" });
        return opts.isVault;
      },
      getCode: async () => opts.code ?? "0x6080",
      getBlockNumber: async (args?: unknown) => {
        blockNumberArgs.push(args);
        return 25_000n;
      },
      getLogs: async (args: { fromBlock: bigint; toBlock: bigint; args: { vault: string } }) => {
        requests.push({ fromBlock: args.fromBlock, toBlock: args.toBlock, vault: args.args.vault });
        if (args.fromBlock !== 10_000n) return [];
        return (opts.logs ?? []).map((l) => ({
          address: l.address,
          args: { owner: OTHER, vault: l.vault },
          blockNumber: 10_005n,
          transactionHash: "0xabc",
        }));
      },
    };
    const config = { ...baseConfig, factory: opts.factory, factoryDeployBlock: 10_000n, logChunkBlocks: 10_000n };
    const origin = await verifyVaultOrigin(client as never, config, VAULT);
    return { origin, requests, blockNumberArgs, isVaultCalls };
  }

  it("asks a hardened factory's isVault in one call, without scanning logs", async () => {
    const verified = await check({ factory: FACTORY, isVault: true });
    expect(verified.origin).toEqual({ status: "verified", factory: FACTORY, blockNumber: null, transactionHash: null });
    expect(verified.isVaultCalls).toEqual([{ address: FACTORY, functionName: "isVault", args: [VAULT] }]);
    expect(verified.requests).toEqual([]);

    // A definitive no is not partial, and a log naming the vault cannot override it.
    const refused = await check({ factory: FACTORY, isVault: false, logs: [{ address: FACTORY, vault: VAULT }] });
    expect(refused.origin).toEqual({ status: "unverified", reason: expect.stringMatching(/did not create this address/) });
    expect(refused.requests).toEqual([]);
  });

  it("falls back to the log scan for a factory without isVault, and rethrows non-RPC errors", async () => {
    const legacy = await check({ factory: FACTORY, logs: [{ address: FACTORY, vault: VAULT }] });
    expect(legacy.origin).toMatchObject({ status: "verified", createdFor: OTHER });
    expect(legacy.isVaultCalls).toHaveLength(1);
    await expect(check({ factory: FACTORY, isVaultError: new TypeError("bug") })).rejects.toThrow("bug");
  });

  it("verifies a vault named by the configured factory's VaultCreated event, scanning from the deploy block", async () => {
    const { origin, requests, blockNumberArgs } = await check({ factory: FACTORY, logs: [{ address: FACTORY, vault: VAULT }] });
    // A cached block number could end the scan before a vault created seconds ago.
    expect(blockNumberArgs).toEqual([{ cacheTime: 0 }]);
    expect(origin).toEqual({ status: "verified", factory: FACTORY, createdFor: OTHER, blockNumber: 10_005n, transactionHash: "0xabc" });
    expect(requests).toEqual([
      { fromBlock: 10_000n, toBlock: 19_999n, vault: VAULT },
      { fromBlock: 20_000n, toBlock: 25_000n, vault: VAULT },
    ]);
  });

  it("refuses look-alike contracts, other emitters, empty addresses, and a missing factory", async () => {
    expect((await check({ factory: FACTORY, logs: [] })).origin).toMatchObject({ status: "unverified", reason: expect.stringMatching(/look-alike/) });
    // A VaultCreated log from any other contract does not count.
    expect((await check({ factory: FACTORY, logs: [{ address: LOOKALIKE, vault: VAULT }] })).origin.status).toBe("unverified");
    expect((await check({ factory: FACTORY, logs: [{ address: FACTORY, vault: LOOKALIKE }] })).origin.status).toBe("unverified");
    expect((await check({ factory: FACTORY, code: "0x" })).origin).toMatchObject({ reason: "There is no contract at this address." });
    expect((await check({ factory: undefined })).origin).toMatchObject({ status: "unverified", reason: expect.stringMatching(/No FrogVaultFactory/) });
  });
});

describe("USD estimates", () => {
  it("applies token and feed decimals", async () => {
    const { usdEstimate } = await import("./chainReads");
    expect(usdEstimate(1_250_000_000n, 6, 99_990_000n, 8)).toBe(1249.875);
    expect(usdEstimate(150_000_000n, 8, 18_000_000_000n, 8)).toBe(270);
    expect(usdEstimate(1n, 6, 0n, 8)).toBeUndefined();
  });
});

describe("display amounts", () => {
  it("groups the integer part without rounding", async () => {
    const { amountText, groupedUnits } = await import("./tokens");
    expect(groupedUnits(12_000_000_000n, 6)).toBe("12,000");
    expect(groupedUnits(1_234_567_890_123n, 8)).toBe("12,345.67890123");
    expect(amountText(5n, { symbol: "X" })).toBe("5 (raw) X");
  });

  it("parses grant ids for revocation by id", async () => {
    const { parseGrantId } = await import("./policy");
    expect(parseGrantId("#7", 10n)).toEqual({ id: 7n });
    expect(parseGrantId("0", 10n).error).toMatch(/start at 1/);
    expect(parseGrantId("10", 10n).error).toMatch(/1–9/);
    expect(parseGrantId("1.5", 10n).error).toMatch(/grant id/);
  });

  it("formats empty, single-grant and nonempty grant ID ranges", async () => {
    const { formatIssuedGrants, parseGrantId } = await import("./policy");
    expect(formatIssuedGrants(1n)).toBe("0");
    expect(formatIssuedGrants(2n)).toBe("1 (id 1)");
    expect(formatIssuedGrants(4n)).toBe("3 (ids 1–3)");
    expect(parseGrantId("1", 1n).error).toBe("This vault has not issued any grants.");
  });

  it("identifies single-permit revocation as permanent in review", async () => {
    const { permitRevocationCopy } = await import("./policy");
    expect(permitRevocationCopy.title).toBe("Revoke this permit");
    expect(permitRevocationCopy.confirmation).toMatch(/permanently.*blocks every later trade/);
  });
});

describe("field status", () => {
  const adapter: Address = "0x2222222222222222222222222222222222222222";
  const grant: GrantView = {
    id: 1n, operator: OTHER, adapter, tokenIn: USDC, tokenOut: VAULT, maxAmountPerTrade: 100n, totalBudget: 300n, spent: 50n,
    expiry: 80_000n, revoked: false, maxExecutionsPerWindow: 4, windowSeconds: 21_600, windowStart: 1000n,
    executionsInWindow: 1, remaining: 3n, windowResetsAt: 22_600n,
  };
  const closedWindow = { ...grant, id: 2n, remaining: 4n, windowResetsAt: 0n };
  const active: Pick<VaultState, "grants" | "adapters" | "nowSeconds"> = {
    nowSeconds: 2000n, grants: [closedWindow, grant], adapters: [{ address: adapter, enabled: true }],
  };
  const revoked = { ...active, grants: [{ ...grant, revoked: true }] };
  const expired = { ...active, nowSeconds: 90_000n };

  it("leads with the current usage window and keeps revoked permits accessible", async () => {
    const { inspectorPermits } = await import("./fieldStatus");
    expect(inspectorPermits({ ...active, grants: [{ ...grant, id: 4n, revoked: true }, ...active.grants] }).map(({ id }) => id))
      .toEqual([1n, 2n, 4n]);
  });

  it("keeps small farms in place and prioritizes active fields only when plots overflow", async () => {
    const { mapPlotIndices } = await import("./fieldStatus");
    expect(mapPlotIndices([])).toEqual([]);
    expect(mapPlotIndices([revoked, active, expired, active])).toEqual([0, 1, 2, 3]);
    expect(mapPlotIndices([revoked, expired, undefined, undefined, active, active])).toEqual([4, 5, 0, 1]);
  });

  it("shows the rate-limit scene only when every enabled active grant has exhausted a current window", async () => {
    const { fieldSceneStatus } = await import("./fieldStatus");
    const exhausted = { ...active, grants: active.grants.map((item) => ({ ...item, remaining: 0n, windowResetsAt: grant.windowResetsAt })) };
    expect(fieldSceneStatus(exhausted)).toBe("rate-limited");
    expect(fieldSceneStatus({ ...exhausted, grants: [grant, exhausted.grants[1]] })).toBe("active");
    expect(fieldSceneStatus({ ...exhausted, nowSeconds: grant.windowResetsAt })).toBe("active");
    expect(fieldSceneStatus({ ...exhausted, adapters: [] })).toBe("paused");
    expect(fieldSceneStatus({ ...exhausted, grants: [] })).toBe("unassigned");
  });

  it("does not treat a failed balance read as an empty balance", async () => {
    const { totalUsd } = await import("./fieldStatus");
    const token = { address: USDC, symbol: "USDC", decimals: 6, balance: 1_000_000n, usdValue: 1,
      config: { allowed: true, oracleCheckDisabled: false, feed: OTHER, maxSpreadBps: 100, maxStaleness: 90_000 } };
    expect(totalUsd({ nativeBalance: 0n, tokens: [token, { ...token, balance: undefined, usdValue: undefined }] })).toEqual({ value: 1, partial: true });
    expect(totalUsd({ nativeBalance: 0n, tokens: [token, { ...token, balance: 0n, usdValue: undefined }] })).toEqual({ value: 1, partial: false });
  });

  it("totals confirmed zero balances as $0.00 without filling unknown amounts", async () => {
    const { totalUsd, formatUsd } = await import("./fieldStatus");
    const token = { address: USDC, symbol: "USDC", decimals: 6, balance: 0n, usdValue: 0,
      config: { allowed: true, oracleCheckDisabled: false, feed: OTHER, maxSpreadBps: 100, maxStaleness: 90_000 } };
    const result = totalUsd({ nativeBalance: 0n, tokens: [token, { ...token, usdValue: undefined }] });
    expect(result).toEqual({ value: 0, partial: false });
    expect(formatUsd(result.value!)).toBe("$0.00");
    expect(totalUsd({ nativeBalance: 0n, tokens: [token, { ...token, balance: undefined, usdValue: undefined }] })).toEqual({ value: undefined, partial: true });
    expect(totalUsd({ tokens: [] })).toEqual({ value: undefined, partial: true });
  });

  it("keeps the USD total unknown when the native read failed and token balances are zero", async () => {
    const { totalUsd } = await import("./fieldStatus");
    const token = { address: USDC, symbol: "USDC", decimals: 6, balance: 0n, usdValue: 0,
      config: { allowed: true, oracleCheckDisabled: false, feed: OTHER, maxSpreadBps: 100, maxStaleness: 90_000 } };
    expect(totalUsd({ tokens: [token], nativeBalance: undefined })).toEqual({ value: undefined, partial: true });
    expect(totalUsd({ tokens: [{ ...token, balance: 1_000_000n, usdValue: 1 }], nativeBalance: undefined }))
      .toEqual({ value: 1, partial: true });
    const { vaultBalanceSummary } = await import("./tokens");
    const native = { symbol: "HBAR", decimals: 18 };
    expect(vaultBalanceSummary({ tokens: [token], nativeBalance: undefined }, native)).toBe("Balances unavailable");
    expect(vaultBalanceSummary({ tokens: [token], nativeBalance: 0n }, native)).toBe("Empty");
  });

  it("preserves spent history and removes all remaining authority when a grant is revoked", async () => {
    const { grantAuthority } = await import("./policy");
    expect(grantAuthority(grant)).toEqual({
      historical: false, spent: 50n, remainingBudget: 250n, remainingExecutions: 3n, windowResetsAt: 22_600n,
    });
    expect(grantAuthority(revoked.grants[0])).toEqual({
      historical: true, spent: 50n, remainingBudget: 0n, remainingExecutions: 0n, windowResetsAt: 0n,
    });
  });

  it("reports an unpriced native deposit as a partial USD estimate", async () => {
    const { totalUsd } = await import("./fieldStatus");
    expect(totalUsd({ tokens: [], nativeBalance: 0n })).toEqual({ value: 0, partial: false });
    expect(totalUsd({ tokens: [], nativeBalance: 1n })).toEqual({ value: undefined, partial: true });
    const { vaultBalanceSummary } = await import("./tokens");
    expect(vaultBalanceSummary({ tokens: [], nativeBalance: 10n ** 18n }, { symbol: "HBAR", decimals: 18 })).toBe("1 HBAR");
  });

  it("labels permissions with the grant and adapter states the vault enforces", async () => {
    const { fieldStatus } = await import("./fieldStatus");
    expect([active, revoked, expired].map(fieldStatus)).toEqual(["active", "revoked", "expired"]);
    expect(fieldStatus({ ...active, adapters: active.adapters.map((item) => ({ ...item, enabled: false })) })).toBe("paused");
    expect(fieldStatus({ ...active, grants: [] })).toBe("unassigned");
  });
});
