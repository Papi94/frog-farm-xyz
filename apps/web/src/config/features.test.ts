import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("signed Farmhand reports flag", () => {
  it("defaults to off", async () => {
    vi.stubEnv("NEXT_PUBLIC_FEATURE_FARMHAND_REPORTS", undefined);
    expect((await import("./features")).features.farmhandReports).toBe(false);
  });

  it("enables the slot without enabling agent proposals", async () => {
    vi.stubEnv("NEXT_PUBLIC_FEATURE_FARMHAND_REPORTS", "true");
    vi.stubEnv("NEXT_PUBLIC_FEATURE_AGENT_PROPOSALS", undefined);
    const { features } = await import("./features");
    expect(features.farmhandReports).toBe(true);
    expect(features.agentProposals).toBe(false);
  });
});
