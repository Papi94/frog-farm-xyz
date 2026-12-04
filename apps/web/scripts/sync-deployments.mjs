import { readFileSync, writeFileSync } from "node:fs";

const readRecord = (file) => JSON.parse(readFileSync(new URL(`../../../deploy/records/${file}`, import.meta.url), "utf8"));
const base = readRecord("84532/deploy-1796327008.json");
const hedera = readRecord("296/hedera-demo-1796328065.json");

const deployments = {
  [base.chainId]: {
    blockNumber: base.blockNumber,
    factory: base.frogVaultFactory,
    uniswapV3Adapter: base.uniswapV3Adapter,
    swapRouter02: base.uniswapV3Router,
    farmhandOperator: hedera.operator,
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
  },
};

writeFileSync(new URL("../src/config/deployments.json", import.meta.url), JSON.stringify(deployments, null, 2) + "\n");
