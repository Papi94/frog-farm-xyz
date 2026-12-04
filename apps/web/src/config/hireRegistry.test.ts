import { expect, it } from "vitest";
import { baseConfig, baseSepoliaConfig, hederaTestnetConfig } from "./chains";
import { getHireRegistry } from "./hireRegistry";

it("shows fed Base assets as not deployed and keeps testnet assets separate", () => {
  const mainnet = getHireRegistry({ ...baseConfig, factory: undefined });
  expect(mainnet.deployment).toBe("not-deployed");
  expect(mainnet.assets.map(({ symbol }) => symbol)).toEqual(["NVDAc", "GOOGLc", "WETH", "cbBTC"]);
  expect(getHireRegistry(baseSepoliaConfig).assets.map(({ symbol }) => symbol)).toEqual(["WETH"]);
  expect(getHireRegistry(hederaTestnetConfig).assets.map(({ symbol }) => symbol)).toEqual(["tWBTC"]);
  expect(getHireRegistry(hederaTestnetConfig).settlement?.symbol).toBe("tUSDC");
});
