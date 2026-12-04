import { afterEach, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeFunctionResult, numberToHex, parseAbi, type Address, type Hex } from "viem";
import { aggregatorV3Abi, erc20Abi, frogVaultAbi } from "@/abi";
import { getHireRegistry } from "@/config/hireRegistry";
import { hederaTestnetConfig } from "@/config/chains";
import settings from "../../../../../schemas/examples/farmhands/balancer.v1/valid/hedera-half-btc.json";
import { prepareHireReview, type HireScope } from "./prepare";
import trenchDigger from "../../../../../schemas/examples/farmhands/trench-digger.v1/valid/hedera-btc-drop.json";
import { decodeSettingsTransaction } from "./transaction";
import { readFarmhandSettings, TRENCH_DIGGER_DEFAULTS } from "./validation";

const scope: HireScope = {
  config: hederaTestnetConfig, vault: "0x1111111111111111111111111111111111111111",
  account: "0x2222222222222222222222222222222222222222", ownerActions: true,
};

it("validates historical Balancer settings and blocks new signing reviews for them", async () => {
  expect(readFarmhandSettings(settings)).toMatchObject({ ok: true });
  for (const review of await Promise.all([
    prepareHireReview(scope, { mode: "hire", settings, options: { comfort: "Standard" } }),
    prepareHireReview(scope, { mode: "settings-only", settings }),
  ])) {
    expect(review).toMatchObject({ simulation: "not-run", canSign: false, checks: [{ code: "farmhand-unavailable" }] });
    expect(review.transaction).toBeUndefined();
  }
});


const adapterAbi = parseAbi([
  "function feeds(address token) view returns (address feed, uint32 maxStaleness)",
  "function quote(address tokenIn, address tokenOut, uint256 amountIn) view returns (uint256)",
]);

afterEach(() => vi.unstubAllGlobals());

it("prepares and simulates a complete hire against mocked JSON-RPC", async () => {
  const registry = getHireRegistry(scope.config);
  const stable = registry.settlement!;
  const [asset] = registry.assets;
  const adapter = registry.adapter!.address;
  const now = 1_798_761_600n;
  const simulated: { to: Address; from?: Address; data: Hex }[] = [];
  const settings = { ...trenchDigger, ...TRENCH_DIGGER_DEFAULTS };

  vi.stubGlobal("fetch", vi.fn(async (_url: URL | string, init: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init.body)) as {
      id: number; method: string; params: unknown[];
    };
    const respond = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
      headers: { "content-type": "application/json" },
    });
    if (method === "eth_getBlockByNumber") return respond({ number: "0x64", timestamp: numberToHex(now), transactions: [] });
    if (method === "eth_getBalance") {
      expect([(params[0] as string).toLowerCase(), params[1]]).toEqual([scope.config.farmhandOperator?.toLowerCase(), "0x64"]);
      return respond("0x1");
    }
    expect(method).toBe("eth_call");
    const call = params[0] as { to: Address; from?: Address; data: Hex };
    if (call.to === scope.vault) {
      const decoded = decodeFunctionData({ abi: frogVaultAbi, data: call.data });
      if (decoded.functionName === "owner") {
        return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "owner", result: scope.account! }));
      }
      if (decoded.functionName === "nextGrantId") {
        return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "nextGrantId", result: 7n }));
      }
      if (decoded.functionName === "multicall") {
        const [inner] = decoded.args;
        const last = decodeFunctionData({ abi: frogVaultAbi, data: inner.at(-1)! });
        if (last.functionName === "priceFloor") {
          expect(last.args).toEqual([7n, 100_000_000n]);
          const floor = encodeFunctionResult({ abi: frogVaultAbi, functionName: "priceFloor", result: [true, 196_000n] });
          return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "multicall", result: ["0x", "0x", "0x", floor] }));
        }
        simulated.push(call);
        expect(decodeSettingsTransaction(call.data).value).toEqual(settings);
        return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "multicall", result: ["0x", "0x", "0x"] }));
      }
      throw new Error(`Unexpected vault function: ${decoded.functionName}`);
    }

    const to = call.to.toLowerCase();
    if (to === adapter.toLowerCase()) {
      const decoded = decodeFunctionData({ abi: adapterAbi, data: call.data });
      if (decoded.functionName === "feeds") {
        const token = decoded.args[0].toLowerCase() === stable.address.toLowerCase() ? stable : asset;
        return respond(encodeFunctionResult({ abi: adapterAbi, functionName: "feeds", result: [token.feed.address, 90_000] }));
      }
      expect(decoded.args.map(String).map((item) => item.toLowerCase())).toEqual([
        stable.address.toLowerCase(), asset.address.toLowerCase(), "100000000",
      ]);
      return respond(encodeFunctionResult({ abi: adapterAbi, functionName: "quote", result: 200_000n }));
    }

    const token = [stable, asset].find(({ address, feed }) =>
      [address, feed.address].some((candidate) => candidate.toLowerCase() === to));
    if (!token) throw new Error(`Unexpected contract: ${call.to}`);
    if (to === token.feed.address.toLowerCase()) {
      if (decodeFunctionData({ abi: aggregatorV3Abi, data: call.data }).functionName === "decimals") {
        return respond(encodeFunctionResult({ abi: aggregatorV3Abi, functionName: "decimals", result: 8 }));
      }
      const price = token === stable ? 100_000_000n : 5_000_000_000_000n;
      return respond(encodeFunctionResult({ abi: aggregatorV3Abi, functionName: "latestRoundData", result: [1n, price, now - 1n, now - 1n, 1n] }));
    }
    if (decodeFunctionData({ abi: erc20Abi, data: call.data }).functionName === "decimals") {
      return respond(encodeFunctionResult({ abi: erc20Abi, functionName: "decimals", result: token.decimals }));
    }
    return respond(encodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", result: 1_000_000_000n }));
  }));

  const result = await prepareHireReview(scope, { mode: "hire", settings, options: { comfort: "Standard" } });
  expect(result).toMatchObject({ canSign: true, simulation: "passed" });
  expect(result.checks.map(({ code }) => code)).toEqual([
    "feed-fresh", "feed-fresh", "operator-funded", "route-exists", "quote-passes", "simulation-passed",
  ]);
  expect(result.transaction?.calls.map(({ functionName }) => functionName)).toEqual(["setAdapter", "setTokens", "grant"]);
  expect(result.permit?.grants.map(({ side }) => side)).toEqual(["buy"]);
  expect(simulated).toEqual([{ from: scope.account, to: scope.vault, data: result.transaction?.data }]);
});
