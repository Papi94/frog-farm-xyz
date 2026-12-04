import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("keeps agent proposals and range orders off by default", async () => {
  vi.stubEnv("NEXT_PUBLIC_FEATURE_AGENT_PROPOSALS", undefined);
  vi.stubEnv("NEXT_PUBLIC_FEATURE_RANGE_ORDERS", undefined);
  const { features } = await import("./features");
  expect(features.agentProposals).toBe(false);
  expect(features.rangeOrders).toBe(false);
});
