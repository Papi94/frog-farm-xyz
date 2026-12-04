import { expect, it } from "vitest";
import { hederaTestnetConfig } from "@/config/chains";
import { buildSetupCalls, encodeMulticall } from "@/lib/vaultCalls";
import type { HireReview, HireScope } from "./prepare";
import { captureHireSigningApproval, requireHireSigningReview } from "./signing";
import { buildSettingsOnlyTransaction } from "./transaction";

const vault = "0x1111111111111111111111111111111111111111";
const account = "0x2222222222222222222222222222222222222222";
const adapter = "0x3333333333333333333333333333333333333333";
const otherVault = "0x4444444444444444444444444444444444444444";
const scope: HireScope = { config: hederaTestnetConfig, vault, account, ownerActions: true };

function review(): HireReview {
  return {
    chainId: scope.config.id, account, mode: "settings-only", canSign: true, simulation: "passed", checks: [],
    transaction: buildSettingsOnlyTransaction(vault, adapter, { newsGate: "on" }),
  };
}

function customReview(adapterEnabled = true): HireReview {
  const calls = buildSetupCalls({ adapter, adapterEnabled, tokens: [], grants: [] });
  const inner = calls.map((call) => call.data);
  return {
    chainId: scope.config.id,
    account,
    mode: "custom",
    canSign: true,
    simulation: "passed",
    checks: [],
    customTransaction: {
      vault,
      calls,
      inner,
      data: encodeMulticall(inner),
    },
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

it("approves valid custom/BYO reviews and refuses unsimulated, mutated, or wrong-vault custom reviews", () => {
  const prepared = customReview(true);
  const approval = captureHireSigningApproval(prepared);
  expect(approval).toBeDefined();
  const verified = requireHireSigningReview(scope, approval, prepared);
  expect(verified.data).toBe(prepared.customTransaction?.data);
  expect(verified.dataSuffix).toBeUndefined();
  expect(verified.inner).toEqual(prepared.customTransaction?.inner);

  // Refuses wrong vault scope.
  expect(() => requireHireSigningReview({ ...scope, vault: otherVault }, approval, prepared)).toThrow(
    /simulate a fresh transaction/,
  );

  // Refuses tampered custom calls after capture.
  const tampered = customReview(false);
  prepared.customTransaction = tampered.customTransaction;
  expect(() => requireHireSigningReview(scope, approval, prepared)).toThrow(/preview changed/);

  // Refuses failed custom simulation even if canSign is flipped.
  const failedCustom: HireReview = { ...customReview(true), simulation: "failed", canSign: false };
  const failedApproval = captureHireSigningApproval(failedCustom);
  failedCustom.canSign = true;
  expect(failedApproval).toBeUndefined();
  expect(() => requireHireSigningReview(scope, failedApproval, failedCustom)).toThrow(/simulate a fresh transaction/);
});
