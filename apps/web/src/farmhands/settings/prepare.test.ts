import { expect, it } from "vitest";
import { hederaTestnetConfig } from "@/config/chains";
import settings from "../../../../../schemas/examples/farmhands/balancer.v1/valid/hedera-half-btc.json";
import { prepareHireReview, type HireScope } from "./prepare";
import { readFarmhandSettings } from "./validation";

const scope: HireScope = {
  config: hederaTestnetConfig, vault: "0x1111111111111111111111111111111111111111",
  account: "0x2222222222222222222222222222222222222222", ownerActions: true,
};

it("validates historical Balancer settings and blocks new signing reviews for them", async () => {
  expect(readFarmhandSettings(settings)).toMatchObject({ ok: true });
  for (const review of await Promise.all([
    prepareHireReview(scope, { mode: "hire", settings, options: { comfort: "Standard" } }),
    prepareHireReview(scope, { mode: "settings-only", settings }),
  ])) {
    expect(review).toMatchObject({ simulation: "not-run", canSign: false, checks: [{ code: "farmhand-unavailable" }] });
    expect(review.transaction).toBeUndefined();
  }
});
