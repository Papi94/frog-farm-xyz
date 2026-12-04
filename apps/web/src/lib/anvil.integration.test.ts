/**
 * End-to-end checks of the web app's chain code against real contracts on a local anvil node. Skipped unless
 * FROGFARM_ANVIL_RPC_URL is set:
 *
 *   cd contracts && forge build
 *   anvil --port 8546 &
 *   cd apps/web && FROGFARM_ANVIL_RPC_URL=http://127.0.0.1:8546 pnpm test anvil
 *
 * It deploys FrogVaultFactory, test tokens, Chainlink mocks, and the mock swap adapter from contracts/out, using
 * anvil's unlocked dev accounts (no keys in this file).
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  parseEventLogs,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { foundry } from "viem/chains";
import { beforeAll, describe, expect, it } from "vitest";
import { frogVaultAbi, frogVaultFactoryAbi } from "@/abi";
import { chainConfigs, type ChainConfig } from "@/config/chains";
import { buildStockTraderGrants } from "@/farmhands/stockTrader";
import { fetchGrant, fetchOwnedVaults, fetchVaultState, verifyVaultOrigin } from "./chainReads";
import { keepSamePermitTotal } from "./grantReplacement";
import { replacementGrant } from "./permit";
import { buildReplacementPreview } from "./preview";
import { describeRevert } from "./revert";
import { routeHash } from "./route";
import { buildFloorSimulation, buildSetupCalls, decodeFloorSimulation, encodeMulticall, encodeRevoke } from "./vaultCalls";

const rpcUrl = process.env.FROGFARM_ANVIL_RPC_URL;
const out = fileURLToPath(new URL("../../../../contracts/out/", import.meta.url));

function artifact(path: string): { abi: Abi; bytecode: Hex } {
  const json = JSON.parse(readFileSync(out + path, "utf8")) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

describe.skipIf(!rpcUrl)("web chain code against anvil", () => {
  const publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl) }) as PublicClient;
  const wallet = createWalletClient({ chain: foundry, transport: http(rpcUrl) });
  let owner: Address;
  let operator: Address;
  let stranger: Address;
  let config: ChainConfig;
  let vault: Address;
  let lookalike: Address;
  let usdc: Address;
  let stock: Address;
  let adapter: Address;
  let buyRoute: Hex;

  async function deploy(path: string, args: readonly unknown[], from: Address): Promise<Address> {
    const { abi, bytecode } = artifact(path);
    const hash = await wallet.deployContract({ abi, bytecode, args, account: from, chain: foundry });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    return receipt.contractAddress!;
  }

  async function send(from: Address, to: Address, data: Hex) {
    const hash = await wallet.sendTransaction({ account: from, to, data, chain: foundry });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe("success");
    return receipt;
  }

  beforeAll(async () => {
    if (!existsSync(out + "FrogVaultFactory.sol/FrogVaultFactory.json")) throw new Error("Run forge build in contracts/ first.");
    [owner, operator, stranger] = await wallet.getAddresses();
    const deployBlock = await publicClient.getBlockNumber();
    const factory = await deploy("FrogVaultFactory.sol/FrogVaultFactory.json", [zeroAddress], owner);
    config = { ...chainConfigs[0], id: foundry.id, name: "Anvil", factory, factoryDeployBlock: deployBlock, tokens: [], adapters: [], feeds: [] };

    const receipt = await send(owner, factory, encodeFunctionData({ abi: frogVaultFactoryAbi, functionName: "createVault", args: [owner] }));
    [{ args: { vault } }] = parseEventLogs({ abi: frogVaultFactoryAbi, eventName: "VaultCreated", logs: receipt.logs });
    // Same bytecode and owner, deployed directly: no VaultCreated event from the configured factory.
    lookalike = await deploy("FrogVault.sol/FrogVault.json", [owner, zeroAddress, false], owner);

    usdc = await deploy("MockERC20.sol/MockERC20.json", ["USD Coin", "USDC", 6], owner);
    stock = await deploy("MockERC20.sol/MockERC20.json", ["Stock", "STOCK", 18], owner);
    adapter = await deploy("MockSwapAdapter.sol/MockSwapAdapter.json", [], owner);
    const usdcFeed = await deploy("MockAggregator.sol/MockAggregator.json", [8, 100_000_000n], owner);
    const stockFeed = await deploy("MockAggregator.sol/MockAggregator.json", [8, 18_000_000_000n], owner);
    const { abi: adapterAbi } = artifact("MockSwapAdapter.sol/MockSwapAdapter.json");
    // 1 USDC (1e6 raw) buys 1/180 STOCK (1e18 / 180 raw): the oracle price, above the 200 bps floor.
    await send(owner, adapter, encodeFunctionData({ abi: adapterAbi, functionName: "setRate", args: [10n ** 30n / 180n] }));
    const { abi: tokenAbi } = artifact("MockERC20.sol/MockERC20.json");
    await send(owner, usdc, encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [vault, 1_000_000_000n] }));

    const oracle = (feed: Address) => ({ allowed: true, oracleCheckDisabled: false, feed, maxSpreadBps: 100, maxStaleness: 90_000 });
    const now = (await publicClient.getBlock()).timestamp;
    const grants = buildStockTraderGrants({
      operator,
      adapter,
      stableToken: usdc,
      stockToken: stock,
      route: { encoding: "token-pair" },
      expiry: now + 86_400n,
      buy: { enabled: true, maxAmountPerTrade: 10_000_000n, totalBudget: 100_000_000n, maxExecutionsPerWindow: 2, windowSeconds: 3_600 },
      sell: { enabled: false, maxAmountPerTrade: 1n, totalBudget: 1n, maxExecutionsPerWindow: 4, windowSeconds: 21_600 },
    });
    buyRoute = grants[0].route;
    const calls = buildSetupCalls({
      adapter,
      adapterEnabled: true,
      tokens: [
        { token: usdc, config: oracle(usdcFeed) },
        { token: stock, config: oracle(stockFeed) },
      ],
      grants: grants.map((g) => g.params),
    });
    // The wizard's review path: simulate the batch plus priceFloor for the new grant, then sign the batch.
    const sim = buildFloorSimulation(calls, [grants[0].params], 1n);
    const floorCall = await publicClient.call({ account: owner, to: vault, data: sim.data });
    const [floor] = decodeFloorSimulation(floorCall.data!, sim.floorOffset);
    expect(floor.oracleChecked).toBe(true);
    // 10 USDC at $180 per STOCK, less 2 x 100 bps.
    expect(floor.floor).toBe((10n ** 19n * 9_800n) / (180n * 10_000n));
    await send(owner, vault, encodeMulticall(calls.map((c) => c.data)));
  }, 60_000);

  it("verifies factory vaults and refuses look-alikes and accounts without code", async () => {
    const origin = await verifyVaultOrigin(publicClient, config, vault);
    // The factory answers isVault directly, so no log (and no createdFor) is needed.
    expect(origin).toMatchObject({ status: "verified", factory: config.factory });
    expect((await verifyVaultOrigin(publicClient, config, lookalike)).status).toBe("unverified");
    expect(await verifyVaultOrigin(publicClient, config, stranger)).toEqual({ status: "unverified", reason: "There is no contract at this address." });
    const owned = await fetchOwnedVaults(publicClient, config, owner);
    expect(owned.items.map((v) => v.vault)).toEqual([vault]);
    expect((await fetchOwnedVaults(publicClient, config, stranger)).items).toEqual([]);
  });

  it("reads grants with rate-limit state and decodes RateLimited from a real execution", async () => {
    const before = await fetchVaultState(publicClient, config, vault);
    expect(before.owner).toBe(owner);
    expect(before.grants).toHaveLength(1);
    expect(before.grants[0]).toMatchObject({ id: 1n, maxExecutionsPerWindow: 2, windowSeconds: 3_600, remaining: 2n, windowResetsAt: 0n });

    const execute = encodeFunctionData({
      abi: frogVaultAbi,
      functionName: "execute",
      args: [1n, 1_000_000n, 0n, buyRoute, before.nowSeconds + 3_600n],
    });
    const first = await send(operator, vault, execute);
    await send(operator, vault, execute);
    const opened = (await publicClient.getBlock({ blockNumber: first.blockNumber })).timestamp;

    const grant = await fetchGrant(publicClient, vault, 1n);
    expect(grant).toMatchObject({ remaining: 0n, windowResetsAt: opened + 3_600n, executionsInWindow: 2 });
    const third = await publicClient.call({ account: operator, to: vault, data: execute }).catch((e: unknown) => e);
    expect(describeRevert(third)).toMatch(new RegExp(`^RateLimited\\(${opened + 3_600n}\\) \\[FrogVault\\]: rate limit reached`));

    const notOwner = await publicClient.call({ account: stranger, to: vault, data: encodeRevoke([1n]) }).catch((e: unknown) => e);
    expect(describeRevert(notOwner)).toMatch(/^OwnableUnauthorizedAccount\(0x[0-9a-fA-F]{40}\) \[FrogVault\]/);
    expect(await fetchGrant(publicClient, vault, 9n)).toBeUndefined();

    // A reviewed replacement preserves the remaining budget of a grant that already traded.
    expect(grant?.spent).toBe(2_000_000n);
    const replacement = replacementGrant(grant!, {
      ...keepSamePermitTotal(grant!, 1_000_000n),
      maxExecutionsPerWindow: grant!.maxExecutionsPerWindow,
      windowSeconds: grant!.windowSeconds,
    }, grant!.expiry, [routeHash(buyRoute)]);
    const route = new Map([[routeHash(buyRoute).toLowerCase(), buyRoute]]);
    const preview = buildReplacementPreview(1n, replacement, {
      chainId: config.id,
      chainName: config.name,
      vault,
      nowSeconds: (await publicClient.getBlock()).timestamp,
      firstGrantId: 2n,
      tokenMeta: () => undefined,
      feedLabel: () => undefined,
      adapterLabel: () => undefined,
      routesByHash: route,
    });
    await publicClient.call({ account: owner, to: vault, data: preview.data });
    const receipt = await send(owner, vault, preview.data);
    expect((await publicClient.getTransaction({ hash: receipt.transactionHash })).input).toBe(preview.data);
    expect(await fetchGrant(publicClient, vault, 1n)).toMatchObject({ revoked: true, spent: 2_000_000n });
    expect(await fetchGrant(publicClient, vault, 2n)).toMatchObject({
      totalBudget: 98_000_000n, maxAmountPerTrade: 1_000_000n, spent: 0n, remaining: 2n, windowResetsAt: 0n,
    });
  });
});
