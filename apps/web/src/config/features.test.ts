import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("keeps agent proposals off by default", async () => {
  vi.stubEnv("NEXT_PUBLIC_FEATURE_AGENT_PROPOSALS", undefined);
  const { features } = await import("./features");
  expect(features.agentProposals).toBe(false);
});
