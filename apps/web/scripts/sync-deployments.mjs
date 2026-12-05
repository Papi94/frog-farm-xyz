import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const recordsDir = new URL("../../../deploy/records/", import.meta.url);
const readRecord = (file) => JSON.parse(readFileSync(new URL(file, recordsDir), "utf8"));
/** The newest `<prefix>-<timestamp>.json` record of a chain, or undefined when there is none. */
const latestRecord = (chainId, prefix) => {
  const pattern = new RegExp(`^${prefix}-\\d+\\.json$`);
  const latest = readdirSync(new URL(`${chainId}/`, recordsDir)).filter((name) => pattern.test(name)).sort().at(-1);
  return latest ? readRecord(`${chainId}/${latest}`) : undefined;
};

const base = readRecord("84532/deploy-1796327008.json");
const baseDemo = latestRecord(84532, "testnet-demo");
const basePool = latestRecord(84532, "uniswap-pool");
const baseGuarded = latestRecord(84532, "guarded-uniswap-v3-adapter");
const hedera = readRecord("296/hedera-demo-1796328065.json");

const deployments = {
  [base.chainId]: {
    blockNumber: base.blockNumber,
    factory: base.frogVaultFactory,
    uniswapV3Adapter: basePool.uniswapV3Adapter,
    guardedUniswapV3Adapter: baseGuarded?.guardedUniswapV3Adapter,
    guardedUniswapV3AdapterOracleRequired: baseGuarded?.oracleRequired,
    swapRouter02: base.uniswapV3Router,
    uniswapV3Pool: basePool.pool,
    uniswapV3PoolFee: basePool.fee,
    tUSDC: basePool.tUSDC,
    tWBTC: basePool.tWBTC,
    btcUsdFeed: baseDemo.tWBTC.chainlinkUsdFeed,
    usdcUsdFeed: baseDemo.tUSDC.chainlinkUsdFeed,
    farmhandOperator: hedera.operator,
    faucet: latestRecord(84532, "testnet-faucet")?.faucet,
  },
  [hedera.chainId]: {
    blockNumber: hedera.blockNumber,
    factory: hedera.frogVaultFactory,
    oracleSwapAdapter: hedera.oracleSwapAdapter,
    tUSDC: hedera.tUSDC,
    tWBTC: hedera.tWBTC,
    btcUsdFeed: hedera.btcUsdFeed,
    usdcUsdFeed: hedera.usdcUsdFeed,
    farmhandOperator: hedera.operator,
    faucet: latestRecord(296, "testnet-faucet")?.faucet,
  },
};

writeFileSync(new URL("../src/config/deployments.json", import.meta.url), JSON.stringify(deployments, null, 2) + "\n");
