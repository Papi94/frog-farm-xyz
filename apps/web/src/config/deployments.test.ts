import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import base from "../../../../deploy/records/84532/deploy-1796327008.json";
import baseDemo from "../../../../deploy/records/84532/testnet-demo-1796410972.json";
import basePool from "../../../../deploy/records/84532/uniswap-pool-1796412046.json";
import baseGuarded from "../../../../deploy/records/84532/guarded-uniswap-v3-adapter-1796458386.json";
import hedera from "../../../../deploy/records/296/hedera-demo-1796328065.json";
import deployments from "./deployments.json";
import { chainConfigs } from "./chains";
import { wagmiConfig } from "./wagmi";

it("ships exactly the addresses and scan start blocks from the live testnet deployment records", () => {
  // The faucets come from their own records; see the next test. toEqual ignores the undefined key.
  expect({ ...deployments[84532], faucet: undefined }).toEqual({
    blockNumber: base.blockNumber,
    factory: base.frogVaultFactory,
    uniswapV3Adapter: basePool.uniswapV3Adapter,
    guardedUniswapV3Adapter: baseGuarded.guardedUniswapV3Adapter,
    guardedUniswapV3AdapterOracleRequired: baseGuarded.oracleRequired,
    swapRouter02: base.uniswapV3Router,
    uniswapV3Pool: basePool.pool,
    uniswapV3PoolFee: basePool.fee,
    tUSDC: basePool.tUSDC,
    tWBTC: basePool.tWBTC,
    btcUsdFeed: baseDemo.tWBTC.chainlinkUsdFeed,
    usdcUsdFeed: baseDemo.tUSDC.chainlinkUsdFeed,
    farmhandOperator: hedera.operator,
  });
  expect({ ...deployments[296], faucet: undefined }).toEqual({
    blockNumber: hedera.blockNumber,
    factory: hedera.frogVaultFactory,
    oracleSwapAdapter: hedera.oracleSwapAdapter,
    tUSDC: hedera.tUSDC,
    tWBTC: hedera.tWBTC,
    btcUsdFeed: hedera.btcUsdFeed,
    usdcUsdFeed: hedera.usdcUsdFeed,
    farmhandOperator: hedera.operator,
  });
  // Base Sepolia trades the demo tokens through UniswapV3Adapter and Frog Farm's own Uniswap v3 pool.
  const baseSepolia = chainConfigs.find(({ id }) => id === 84532);
  // The guarded adapter is listed second, so the wizard and hires keep the plain adapter.
  expect(baseSepolia?.adapters.map(({ kind, address }) => [kind, address])).toEqual([
    ["uniswap-v3", basePool.uniswapV3Adapter],
    ["uniswap-v3", baseGuarded.guardedUniswapV3Adapter],
  ]);
  expect(baseSepolia?.guardedAdapters).toEqual([{ address: baseGuarded.guardedUniswapV3Adapter, oracleRequired: false }]);
  expect(baseGuarded.oracleRequired).toBe(false);
  expect(baseSepolia?.tokens.map(({ symbol, address, feed }) => [symbol, address, feed?.address])).toEqual([
    ["tUSDC", basePool.tUSDC, baseDemo.tUSDC.chainlinkUsdFeed],
    ["tWBTC", basePool.tWBTC, baseDemo.tWBTC.chainlinkUsdFeed],
  ]);
  expect(baseSepolia?.uniswapV3?.pools).toEqual([
    { address: basePool.pool, token0: basePool.tUSDC, token1: basePool.tWBTC, fee: basePool.fee },
  ]);
});

it.each([84532, 296] as const)("ships the chain %i testnet faucet only from its latest deployment record", (chainId) => {
  const dir = new URL(`../../../../deploy/records/${chainId}/`, import.meta.url);
  const records = readdirSync(dir).filter((name) => /^testnet-faucet-\d+\.json$/.test(name)).sort();
  const latest = records.at(-1);
  const recorded = latest ? (JSON.parse(readFileSync(new URL(latest, dir), "utf8")) as { faucet: string }).faucet : undefined;
  expect(recorded).toBeDefined();
  expect((deployments[chainId] as { faucet?: string }).faucet).toBe(recorded);
  expect(chainConfigs.find(({ id }) => id === chainId)?.faucet?.toLowerCase()).toBe(recorded?.toLowerCase());
  expect(chainConfigs.filter(({ testnet }) => !testnet).map(({ faucet }) => faucet)).toEqual([undefined, undefined]);
});

it("offers both testnets first and registers all four chain IDs with the wallet", () => {
  expect(chainConfigs.map(({ id }) => id)).toEqual([84532, 296, 8453, 295]);
  expect(wagmiConfig.chains.map(({ id }) => id)).toEqual([84532, 296, 8453, 295]);
  expect(chainConfigs.filter((chain) => chain.testnet).flatMap((chain) => chain.tokens.map(({ kind }) => kind))).not.toContain("stock");
});
