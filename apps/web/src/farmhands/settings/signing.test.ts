import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { hederaTestnetConfig } from "@/config/chains";
import { executeTx } from "@/lib/tx";
import { buildSetupCalls, encodeMulticall, type VaultCall } from "@/lib/vaultCalls";
import type { HireReview, HireScope } from "./prepare";
import { captureHireSigningApproval, requireHireSigningReview } from "./signing";
import { buildSettingsOnlyTransaction } from "./transaction";

const mockWriteContract = vi.fn();
const mockGetConnection = vi.fn();
const mockClientCall = vi.fn();

vi.mock("wagmi", () => ({
  useConfig: () => ({}),
}));

vi.mock("wagmi/actions", () => ({
  getConnection: (...args: unknown[]) => mockGetConnection(...args),
  writeContract: (...args: unknown[]) => mockWriteContract(...args),
}));

vi.mock("./chainFacts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chainFacts")>();
  return {
    ...actual,
    hireReadClient: () => ({
      call: (...args: unknown[]) => mockClientCall(...args),
    }),
  };
});

vi.mock("@/lib/hooks", () => ({
  useLocalStorage: () => [null, () => undefined],
  useTx: () => ({
    state: { status: "idle" as const },
    busy: false,
    reset: () => undefined,
    run: (_chainId: number, send: () => Promise<`0x${string}`>) =>
      executeTx({
        guard: { current: false },
        send,
        wait: async () => {
          throw new Error("unexpected wait");
        },
        setState: () => undefined,
      }),
  }),
}));

import { useHireFarmhand } from "./hooks";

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

it("rejects a custom grant targeting the hosted Farmhand operator in useHireFarmhand.sign without calling writeContract", async () => {
  mockWriteContract.mockReset();
  mockClientCall.mockReset().mockResolvedValue({ data: "0x" });
  mockGetConnection.mockReset().mockReturnValue({ chainId: scope.config.id, address: account });

  const hostedOp = scope.config.farmhandOperator!;
  const [stableToken, assetToken] = scope.config.tokens;
  const callsWithHostedOp = buildSetupCalls({
    adapter,
    adapterEnabled: true,
    tokens: [],
    grants: [
      {
        operator: hostedOp,
        adapter,
        tokenIn: stableToken.address,
        tokenOut: assetToken.address,
        maxAmountPerTrade: 50_000_000n,
        totalBudget: 200_000_000n,
        expiry: 1_900_000_000n,
        maxExecutionsPerWindow: 4,
        windowSeconds: 21_600,
        routeHashes: ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
      },
    ],
  });

  let capturedHire: ReturnType<typeof useHireFarmhand> | undefined;
  function Harness() {
    capturedHire = useHireFarmhand(scope);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  expect(capturedHire).toBeDefined();

  const prepared = await capturedHire!.prepareCustomHire(callsWithHostedOp);
  expect(prepared.canSign).toBe(false);
  expect(prepared.simulation).toBe("not-run");
  expect(prepared.checks).toEqual([
    expect.objectContaining({
      code: "settings-invalid",
      severity: "blocking",
      text: expect.stringMatching(/Use a hosted Farmhand plan for the Frog Farm operator/),
    }),
  ]);
  expect(mockClientCall).not.toHaveBeenCalled();
  await expect(capturedHire!.sign(prepared)).rejects.toThrow(/simulate a fresh transaction/);
  expect(mockWriteContract).not.toHaveBeenCalled();
});

it("rejects a hosted-operator grant nested inside a custom multicall in prepareCustomHire, requireHireSigningReview, and useHireFarmhand.sign", async () => {
  mockWriteContract.mockReset();
  mockClientCall.mockReset().mockResolvedValue({ data: "0x" });
  mockGetConnection.mockReset().mockReturnValue({ chainId: scope.config.id, address: account });

  const hostedOp = scope.config.farmhandOperator!;
  const [stableToken, assetToken] = scope.config.tokens;
  const innerGrantCalls = buildSetupCalls({
    adapter,
    adapterEnabled: true,
    tokens: [],
    grants: [
      {
        operator: hostedOp,
        adapter,
        tokenIn: stableToken.address,
        tokenOut: assetToken.address,
        maxAmountPerTrade: 50_000_000n,
        totalBudget: 200_000_000n,
        expiry: 1_900_000_000n,
        maxExecutionsPerWindow: 4,
        windowSeconds: 21_600,
        routeHashes: ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
      },
    ],
  });
  const nestedCalls: VaultCall[] = [
    {
      functionName: "grant",
      data: encodeMulticall(innerGrantCalls.map((call) => call.data)),
    },
  ];
  const nestedInner = nestedCalls.map((call) => call.data);
  const directNestedReview: HireReview = {
    chainId: scope.config.id,
    account,
    mode: "custom",
    canSign: true,
    simulation: "passed",
    checks: [],
    customTransaction: {
      vault,
      calls: nestedCalls,
      inner: nestedInner,
      data: encodeMulticall(nestedInner),
    },
  };
  const approval = captureHireSigningApproval(directNestedReview);
  expect(approval).toBeDefined();
  expect(() => requireHireSigningReview(scope, approval, directNestedReview)).toThrow(
    /Use a hosted Farmhand plan for the Frog Farm operator/,
  );

  let capturedHire: ReturnType<typeof useHireFarmhand> | undefined;
  function Harness() {
    capturedHire = useHireFarmhand(scope);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  const prepared = await capturedHire!.prepareCustomHire(nestedCalls);
  expect(prepared.canSign).toBe(false);
  expect(prepared.simulation).toBe("not-run");
  expect(prepared.checks).toEqual([
    expect.objectContaining({
      code: "settings-invalid",
      severity: "blocking",
      text: expect.stringMatching(/Use a hosted Farmhand plan for the Frog Farm operator/),
    }),
  ]);
  expect(mockClientCall).not.toHaveBeenCalled();
  await expect(capturedHire!.sign(prepared)).rejects.toThrow(/simulate a fresh transaction/);
  expect(mockWriteContract).not.toHaveBeenCalled();
});
