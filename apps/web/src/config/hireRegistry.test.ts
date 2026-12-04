import { expect, it } from "vitest";
import { baseConfig, baseSepoliaConfig, hederaTestnetConfig } from "./chains";
import { getHireRegistry } from "./hireRegistry";

it("shows fed Base assets as not deployed and keeps testnet assets separate", () => {
  const mainnet = getHireRegistry({ ...baseConfig, factory: undefined });
  expect(mainnet.deployment).toBe("not-deployed");
  expect(mainnet.assets.map(({ symbol }) => symbol)).toEqual(["NVDAc", "GOOGLc", "WETH", "cbBTC"]);
  expect(getHireRegistry(baseSepoliaConfig).assets.map(({ symbol }) => symbol)).toEqual(["tWBTC"]);
  expect(getHireRegistry(baseSepoliaConfig).settlement?.symbol).toBe("tUSDC");
  expect(getHireRegistry(hederaTestnetConfig).assets.map(({ symbol }) => symbol)).toEqual(["tWBTC"]);
  expect(getHireRegistry(hederaTestnetConfig).settlement?.symbol).toBe("tUSDC");
});


it("lists the final roster in order and keeps Blue Chip exclusive to Base mainnet", () => {
  const entries = ["weathervane", "trench-digger", "blue-chip", "bring-your-own"];
  for (const config of [baseSepoliaConfig, hederaTestnetConfig]) {
    const { roster } = getHireRegistry(config);
    expect(roster.map(({ id }) => id)).toEqual(entries);
    expect(roster.map(({ availability }) => availability)).toEqual(["available", "available", "unavailable", "available"]);
  }
  const { roster } = getHireRegistry({ ...baseConfig, factory: undefined });
  expect(roster.map(({ id }) => id)).toEqual(entries);
  expect(roster.find(({ id }) => id === "blue-chip")).toMatchObject({ chainId: 8453, availability: "coming-soon" });
  expect(roster.find(({ id }) => id === "bring-your-own")).toMatchObject({ href: "/permissions?operator=custom", availability: "not-deployed" });
});
