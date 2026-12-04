import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import base from "../../../../deploy/records/84532/deploy-1796327008.json";
import hedera from "../../../../deploy/records/296/hedera-demo-1796328065.json";
import deployments from "./deployments.json";
import { chainConfigs } from "./chains";
import { wagmiConfig } from "./wagmi";

it("ships exactly the addresses and scan start blocks from the live testnet deployment records", () => {
  expect(deployments[84532]).toEqual({
    blockNumber: base.blockNumber,
    factory: base.frogVaultFactory,
    uniswapV3Adapter: base.uniswapV3Adapter,
    swapRouter02: base.uniswapV3Router,
    farmhandOperator: hedera.operator,
  });
  // The faucet comes from its own record; see the next test. toEqual ignores the undefined key.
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
});

it("ships the testnet faucet only from its latest Hedera testnet deployment record", () => {
  const dir = new URL("../../../../deploy/records/296/", import.meta.url);
  const records = readdirSync(dir).filter((name) => /^testnet-faucet-\d+\.json$/.test(name)).sort();
  const latest = records.at(-1);
  const recorded = latest ? (JSON.parse(readFileSync(new URL(latest, dir), "utf8")) as { faucet: string }).faucet : undefined;
  expect((deployments[296] as { faucet?: string }).faucet).toBe(recorded);
  expect((deployments[84532] as { faucet?: string }).faucet).toBeUndefined();
  expect(chainConfigs.find(({ id }) => id === 296)?.faucet?.toLowerCase()).toBe(recorded?.toLowerCase());
  expect(chainConfigs.filter(({ testnet }) => !testnet).map(({ faucet }) => faucet)).toEqual([undefined, undefined]);
});

it("offers both testnets first and registers all four chain IDs with the wallet", () => {
  expect(chainConfigs.map(({ id }) => id)).toEqual([84532, 296, 8453, 295]);
  expect(wagmiConfig.chains.map(({ id }) => id)).toEqual([84532, 296, 8453, 295]);
  expect(chainConfigs.filter((chain) => chain.testnet).flatMap((chain) => chain.tokens.map(({ kind }) => kind))).not.toContain("stock");
});
