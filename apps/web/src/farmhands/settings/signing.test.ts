import { expect, it } from "vitest";
import { hederaTestnetConfig } from "@/config/chains";
import type { HireReview, HireScope } from "./prepare";
import { captureHireSigningApproval, requireHireSigningReview } from "./signing";
import { buildSettingsOnlyTransaction } from "./transaction";

const vault = "0x1111111111111111111111111111111111111111";
const account = "0x2222222222222222222222222222222222222222";
const adapter = "0x3333333333333333333333333333333333333333";
const scope: HireScope = { config: hederaTestnetConfig, vault, account, ownerActions: true };

function review(): HireReview {
  return {
    chainId: scope.config.id, account, mode: "settings-only", canSign: true, simulation: "passed", checks: [],
    transaction: buildSettingsOnlyTransaction(vault, adapter, { newsGate: "on" }),
  };
}

it("refuses signing after a failed simulation, even if canSign was set to true", () => {
  const failed: HireReview = { ...review(), simulation: "failed", canSign: false };
  const approval = captureHireSigningApproval(failed);
  failed.canSign = true;
  expect(approval).toBeUndefined();
  expect(() => requireHireSigningReview(scope, approval, failed)).toThrow(/simulate a fresh transaction/);
});

it("refuses signing when the whole reviewed transaction is replaced by a different valid payload", () => {
  const prepared = review();
  const approval = captureHireSigningApproval(prepared);
  expect(requireHireSigningReview(scope, approval, prepared).data).toBe(prepared.transaction?.data);
  prepared.transaction = buildSettingsOnlyTransaction(vault, adapter, { newsGate: "off" });
  expect(() => requireHireSigningReview(scope, approval, prepared)).toThrow(/preview changed/);
});

it("refuses an approved review when its simulation state later fails", () => {
  const prepared = review();
  const approval = captureHireSigningApproval(prepared);
  prepared.simulation = "failed";
  expect(() => requireHireSigningReview(scope, approval, prepared)).toThrow(/simulate a fresh transaction/);
});
