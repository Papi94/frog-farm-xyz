import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { encodeEventTopics, encodeAbiParameters, type Address, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import { frogVaultAbi } from "@/abi";
import { TradeToastStack } from "@/components/vault/TradeToast";
import { baseSepoliaConfig, hederaTestnetConfig } from "@/config/chains";
import type { HeartbeatExecution, VaultSummaryPlan } from "@/lib/indexer/generated";
import { notificationStatusBadge } from "@/screens/SettingsScreen";
import { handleVaultHeartbeatExecution, type VaultTradeAlertContext } from "@/screens/VaultScreen";
import {
  advanceTradeToastTracker,
  canSendTradeNotification,
  canShowTradeToast,
  createTradeToastTracker,
  dispatchTradeNotification,
  explorerNameForChain,
  formatTradeToastEvent,
  readNotificationPermission,
  resolveTradeToastAgentName,
  toggleTradeNotificationPreference,
  verifyExecutionOnChain,
} from "./tradeToast";

const VAULT = "0xc27ee903d5dba3bb844a3aa15f303231ed9a1272" as Address;
const OPERATOR = "0x8959ece1cc5b6b330598141d82258e96c45fd05b" as Address;
const TX_1 = "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex;
const TX_2 = "0x2222222222222222222222222222222222222222222222222222222222222222" as Hex;
const ROUTE_HASH = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Hex;

const [tUSDC, tWBTC] = hederaTestnetConfig.tokens;
const HEDERA_TOKENS = [
  { address: tUSDC.address, symbol: tUSDC.symbol, decimals: tUSDC.decimals },
  { address: tWBTC.address, symbol: tWBTC.symbol, decimals: tWBTC.decimals },
] as const;

function makeExecution(overrides: Partial<HeartbeatExecution> = {}): HeartbeatExecution {
  return {
    grantId: "1",
    txHash: TX_1,
    block: 43922400,
    blockTime: "1796389000",
    tokenIn: tUSDC.address,
    tokenOut: tWBTC.address,
    amountIn: "10000000", // 10 tUSDC (6 decimals)
    amountOut: "20000", // 0.0002 tWBTC (8 decimals)
    minAmountOut: "19800",
    ...overrides,
  };
}

function makeExecutedLog(exec: HeartbeatExecution, emitter: Address = VAULT, removed = false) {
  const topics = encodeEventTopics({
    abi: frogVaultAbi,
    eventName: "Executed",
    args: {
      grantId: BigInt(exec.grantId),
      operator: OPERATOR,
    },
  });
  const data = encodeAbiParameters(
    [
      { name: "tokenIn", type: "address" },
      { name: "tokenOut", type: "address" },
      { name: "amountIn", type: "uint256" },
      { name: "amountOut", type: "uint256" },
      { name: "minAmountOut", type: "uint256" },
      { name: "routeHash", type: "bytes32" },
    ],
    [
      exec.tokenIn,
      exec.tokenOut,
      BigInt(exec.amountIn),
      BigInt(exec.amountOut),
      BigInt(exec.minAmountOut),
      ROUTE_HASH,
    ],
  );
  return { address: emitter, topics, data, removed };
}

describe("TradeToast formatting and explorer links", () => {
  it("formats exact buy, sell, and swap toast copy with HashScan and BaseScan links", () => {
    expect(explorerNameForChain(hederaTestnetConfig)).toBe("HashScan");
    expect(explorerNameForChain(baseSepoliaConfig)).toBe("BaseScan");

    const buyToast = formatTradeToastEvent({
      config: hederaTestnetConfig,
      vault: VAULT,
      execution: makeExecution(),
      tokens: HEDERA_TOKENS,
      plan: {
        farmhand: "trench-digger",
        kind: "hosted",
        settingsStatus: "verified",
        grants: [
          {
            grantId: "1",
            role: "buy",
            tokenIn: tUSDC.address,
            tokenOut: tWBTC.address,
            maxAmountPerTradeRaw: "50000000",
            totalBudgetRaw: "200000000",
            spentRaw: "10000000",
            expiry: "1799000000",
            revoked: false,
            window: { max: 2, seconds: 21600, usedNow: 1, resetsAt: null },
          },
        ],
        assets: [],
      },
    });

    expect(buyToast.sentence).toBe("Trench Digger bought 0.0002 tWBTC for 10 tUSDC");
    expect(buyToast.explorerLabel).toBe("HashScan");
    expect(buyToast.explorerUrl).toContain("hashscan.io");
    expect(buyToast.explorerUrl).toContain(TX_1);

    const sellToast = formatTradeToastEvent({
      config: baseSepoliaConfig,
      vault: VAULT,
      execution: makeExecution({
        grantId: "2",
        txHash: TX_2,
        tokenIn: tWBTC.address,
        tokenOut: tUSDC.address,
        amountIn: "20000",
        amountOut: "10500000",
      }),
      tokens: HEDERA_TOKENS,
      plan: {
        farmhand: "weathervane",
        kind: "hosted",
        settingsStatus: "verified",
        grants: [
          {
            grantId: "2",
            role: "sell",
            tokenIn: tWBTC.address,
            tokenOut: tUSDC.address,
            maxAmountPerTradeRaw: "1000000",
            totalBudgetRaw: "10000000",
            spentRaw: "20000",
            expiry: "1799000000",
            revoked: false,
            window: { max: 2, seconds: 21600, usedNow: 1, resetsAt: null },
          },
        ],
        assets: [],
      },
    });

    expect(sellToast.sentence).toBe("Weathervane sold 0.0002 tWBTC for 10.5 tUSDC");
    expect(sellToast.explorerLabel).toBe("BaseScan");
    expect(sellToast.explorerUrl).toContain("basescan.org");

    // Never invents a hosted Farmhand name when settingsStatus is missing or invalid.
    expect(
      resolveTradeToastAgentName({
        plan: { farmhand: "trench-digger", kind: "hosted", settingsStatus: "missing" },
      }),
    ).toBe("Hosted plan");
    expect(
      resolveTradeToastAgentName({
        plan: { farmhand: null, kind: "byo", settingsStatus: null },
      }),
    ).toBe("Your own agent");
  });

  it("renders a polite live region even when empty and renders dismissible toast items with explorer links", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(TradeToastStack, { items: [], onDismiss: () => undefined }),
    );
    expect(emptyHtml).toContain('aria-live="polite"');
    expect(emptyHtml).toContain('aria-label="Trade notifications"');
    expect(emptyHtml).not.toContain('role="status"');

    const toast = formatTradeToastEvent({
      config: hederaTestnetConfig,
      vault: VAULT,
      execution: makeExecution(),
      tokens: HEDERA_TOKENS,
      plan: {
        farmhand: "trench-digger",
        kind: "hosted",
        settingsStatus: "verified",
        grants: [],
        assets: [],
      },
    });
    const filledHtml = renderToStaticMarkup(
      createElement(TradeToastStack, { items: [toast], onDismiss: () => undefined }),
    );
    expect(filledHtml.match(/aria-live="polite"/g)).toHaveLength(1);
    // Keep a single polite live region on the outer container with no nested role="status".
    expect(filledHtml).not.toContain('role="status"');
    expect(filledHtml).toContain("Trench Digger bought 0.0002 tWBTC for 10 tUSDC");
    expect(filledHtml).toContain("View on HashScan");
    expect(filledHtml).toContain('aria-label="Dismiss trade notification"');
  });
});

describe("TradeToast tracker deduplication and advancement", () => {
  it("baselines initial latestExecution without popping stale toasts, advances on new txHash, and deduplicates", () => {
    const exec1 = makeExecution({ txHash: TX_1, block: 100 });
    const exec2 = makeExecution({ txHash: TX_2, block: 105 });
    const staleExec = makeExecution({
      txHash: "0x3333333333333333333333333333333333333333333333333333333333333333" as Hex,
      block: 95,
    });

    // Waits until both heartbeatReady and originVerified are true.
    let tracker = createTradeToastTracker();
    const unverifiedStep = advanceTradeToastTracker(tracker, {
      chainId: 296,
      vault: VAULT,
      execution: exec1,
      heartbeatReady: true,
      originVerified: false,
    });
    expect(unverifiedStep.newExecution).toBeNull();
    tracker = unverifiedStep.nextTracker;

    // First verified ready observation baselines exec1 silently.
    const baseline = advanceTradeToastTracker(tracker, {
      chainId: 296,
      vault: VAULT,
      execution: exec1,
      heartbeatReady: true,
      originVerified: true,
    });
    expect(baseline.newExecution).toBeNull();
    tracker = baseline.nextTracker;

    // Re-observing exec1 stays deduplicated.
    const dup1 = advanceTradeToastTracker(tracker, {
      chainId: 296,
      vault: VAULT,
      execution: exec1,
      heartbeatReady: true,
      originVerified: true,
    });
    expect(dup1.newExecution).toBeNull();
    tracker = dup1.nextTracker;

    // Regressed block number from stale response is ignored.
    const regressed = advanceTradeToastTracker(tracker, {
      chainId: 296,
      vault: VAULT,
      execution: staleExec,
      heartbeatReady: true,
      originVerified: true,
    });
    expect(regressed.newExecution).toBeNull();
    tracker = regressed.nextTracker;

    // Advancing to exec2 emits exactly once.
    const advanced = advanceTradeToastTracker(tracker, {
      chainId: 296,
      vault: VAULT,
      execution: exec2,
      heartbeatReady: true,
      originVerified: true,
    });
    expect(advanced.newExecution?.txHash).toBe(TX_2);
    tracker = advanced.nextTracker;

    // Repeated exec2 (even uppercase) is deduplicated.
    const dup2 = advanceTradeToastTracker(tracker, {
      chainId: 296,
      vault: VAULT,
      execution: { ...exec2, txHash: TX_2.toUpperCase() as Hex },
      heartbeatReady: true,
      originVerified: true,
    });
    expect(dup2.newExecution).toBeNull();
  });

  it("emits when a vault starts with null latestExecution and later executes its first trade", () => {
    let tracker = createTradeToastTracker();
    const init = advanceTradeToastTracker(tracker, {
      chainId: 296,
      vault: VAULT,
      execution: null,
      heartbeatReady: true,
      originVerified: true,
    });
    expect(init.newExecution).toBeNull();
    tracker = init.nextTracker;

    const firstTrade = advanceTradeToastTracker(tracker, {
      chainId: 296,
      vault: VAULT,
      execution: makeExecution({ txHash: TX_1, block: 200 }),
      heartbeatReady: true,
      originVerified: true,
    });
    expect(firstTrade.newExecution?.txHash).toBe(TX_1);
  });
});

describe("Browser Notification opt-in and on-chain verification gates", () => {
  it("requests browser permission only when toggled on from default, never on turn-off or denied", async () => {
    expect(readNotificationPermission(null)).toBe("unsupported");
    expect(readNotificationPermission({ permission: "default" })).toBe("default");
    expect(notificationStatusBadge(true, "granted")).toEqual({ label: "Enabled", kind: "success" });
    expect(notificationStatusBadge(true, "denied")).toEqual({
      label: "Blocked in browser settings",
      kind: "warning",
    });
    expect(notificationStatusBadge(false, "default")).toEqual({ label: "Off", kind: "neutral" });
    expect(notificationStatusBadge(false, "unsupported")).toEqual({
      label: "Not supported in this browser",
      kind: "neutral",
    });

    const requestGranted = vi.fn(async () => "granted" as NotificationPermission);
    // Turning off never prompts.
    const offRes = await toggleTradeNotificationPreference(false, {
      permission: "default",
      requestPermission: requestGranted,
    });
    expect(offRes.enabled).toBe(false);
    expect(requestGranted).not.toHaveBeenCalled();

    // Turning on from default prompts once and enables when granted.
    const onRes = await toggleTradeNotificationPreference(true, {
      permission: "default",
      requestPermission: requestGranted,
    });
    expect(requestGranted).toHaveBeenCalledTimes(1);
    expect(onRes).toEqual({ enabled: true, permission: "granted" });

    // Turning on when denied does not prompt again.
    const requestDenied = vi.fn(async () => "denied" as NotificationPermission);
    const deniedRes = await toggleTradeNotificationPreference(true, {
      permission: "denied",
      requestPermission: requestDenied,
    });
    expect(requestDenied).not.toHaveBeenCalled();
    expect(deniedRes.enabled).toBe(false);
    expect(deniedRes.feedback).toContain("blocked in your browser settings");
  });

  it("enforces owner-only and verified-only gating on desktop trade notifications", () => {
    const base = {
      enabled: true,
      permission: "granted" as const,
      originVerified: true,
      isOwner: true,
      receiptVerified: true,
      settingsVerifiedOrByo: true,
    };
    expect(canSendTradeNotification(base)).toBe(true);
    expect(canSendTradeNotification({ ...base, enabled: false })).toBe(false);
    expect(canSendTradeNotification({ ...base, permission: "default" })).toBe(false);
    expect(canSendTradeNotification({ ...base, originVerified: false })).toBe(false);
    expect(canSendTradeNotification({ ...base, isOwner: false })).toBe(false);
    expect(canSendTradeNotification({ ...base, receiptVerified: false })).toBe(false);
    expect(canSendTradeNotification({ ...base, settingsVerifiedOrByo: false })).toBe(false);
  });

  it("verifies Executed receipts strictly on-chain and fails closed on spoofed or mismatched logs", async () => {
    const exec = makeExecution();
    const validLog = makeExecutedLog(exec, VAULT, false);

    const okClient = {
      getTransactionReceipt: vi.fn(async () => ({
        status: "success" as const,
        transactionHash: exec.txHash,
        blockNumber: BigInt(exec.block),
        logs: [validLog],
      })),
    };
    expect(await verifyExecutionOnChain(okClient as never, VAULT, exec)).toBe(true);

    // Mismatched amountOut fails closed.
    expect(
      await verifyExecutionOnChain(okClient as never, VAULT, { ...exec, amountOut: "99999" }),
    ).toBe(false);

    // Wrong emitter address fails closed.
    const wrongVaultClient = {
      getTransactionReceipt: vi.fn(async () => ({
        status: "success" as const,
        transactionHash: exec.txHash,
        blockNumber: BigInt(exec.block),
        logs: [makeExecutedLog(exec, OPERATOR, false)],
      })),
    };
    expect(await verifyExecutionOnChain(wrongVaultClient as never, VAULT, exec)).toBe(false);

    // Reverted receipt fails closed.
    const revertedClient = {
      getTransactionReceipt: vi.fn(async () => ({
        status: "reverted" as const,
        transactionHash: exec.txHash,
        blockNumber: BigInt(exec.block),
        logs: [validLog],
      })),
    };
    expect(await verifyExecutionOnChain(revertedClient as never, VAULT, exec)).toBe(false);

    // Removed log fails closed.
    const removedClient = {
      getTransactionReceipt: vi.fn(async () => ({
        status: "success" as const,
        transactionHash: exec.txHash,
        blockNumber: BigInt(exec.block),
        logs: [makeExecutedLog(exec, VAULT, true)],
      })),
    };
    expect(await verifyExecutionOnChain(removedClient as never, VAULT, exec)).toBe(false);

    // RPC error fails closed.
    const throwingClient = {
      getTransactionReceipt: vi.fn(async () => {
        throw new Error("RPC down");
      }),
    };
    expect(await verifyExecutionOnChain(throwingClient as never, VAULT, exec)).toBe(false);
  });

  it("dispatches browser notifications tagged by txHash for deduplication", () => {
    const calls: Array<{ title: string; options?: NotificationOptions }> = [];
    class FakeNotification {
      onclick: ((this: Notification, ev: Event) => unknown) | null = null;
      constructor(title: string, options?: NotificationOptions) {
        calls.push({ title, options });
      }
    }
    const toast = formatTradeToastEvent({
      config: hederaTestnetConfig,
      vault: VAULT,
      execution: makeExecution(),
      tokens: HEDERA_TOKENS,
      plan: {
        farmhand: "trench-digger",
        kind: "hosted",
        settingsStatus: "verified",
        grants: [],
        assets: [],
      },
    });
    const instance = dispatchTradeNotification(toast, FakeNotification as never);
    expect(instance).not.toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].title).toBe("Frog Farm · On-chain trade");
    expect(calls[0].options?.body).toBe("Trench Digger bought 0.0002 tWBTC for 10 tUSDC");
    expect(calls[0].options?.tag).toBe(toast.id);
  });

  it("gates VaultScreen in-page trade toasts and desktop notifications fail-closed on receipt, ownership, and RPC errors", async () => {
    expect(canShowTradeToast({ originVerified: true, isOwner: true, receiptVerified: true })).toBe(true);
    expect(canShowTradeToast({ originVerified: false, isOwner: true, receiptVerified: true })).toBe(false);
    expect(canShowTradeToast({ originVerified: true, isOwner: false, receiptVerified: true })).toBe(false);
    expect(canShowTradeToast({ originVerified: true, isOwner: true, receiptVerified: false })).toBe(false);

    const exec = makeExecution();
    const validLog = makeExecutedLog(exec, VAULT, false);
    const verifiedPlan: VaultSummaryPlan = {
      planId: TX_2,
      kind: "hosted",
      farmhand: "trench-digger",
      operator: OPERATOR,
      settingsStatus: "verified",
      settingsInvalidCode: null,
      settings: { schema: "trench-digger.v2", hash: TX_2 },
      hiredAt: { block: 43922000, time: "1796380000" },
      state: "running",
      activity: "holding",
      endReason: null,
      endsAt: "1799000000",
      liveness: { status: "live", lastCheckAt: "1796388900", nextCheckAt: "1796389200" },
      latest: null,
      grants: [
        {
          grantId: "1",
          role: "buy",
          tokenIn: tUSDC.address,
          tokenOut: tWBTC.address,
          maxAmountPerTradeRaw: "50000000",
          totalBudgetRaw: "200000000",
          spentRaw: "10000000",
          expiry: "1799000000",
          revoked: false,
          window: { max: 2, seconds: 21600, usedNow: 1, resetsAt: null },
        },
      ],
      assets: [],
    };

    const makeOkClient = () => ({
      getTransactionReceipt: vi.fn(async () => ({
        status: "success" as const,
        transactionHash: exec.txHash,
        blockNumber: BigInt(exec.block),
        logs: [validLog],
      })),
    });

    const baseCtx = (overrides: Partial<VaultTradeAlertContext> = {}): VaultTradeAlertContext => ({
      tokens: HEDERA_TOKENS,
      plan: verifiedPlan,
      heartbeatPlanKind: "hosted",
      heartbeatSettingsStatus: "verified",
      verifiedSettingsHash: TX_2,
      tradeNotificationsPref: "true",
      isOwner: true,
      publicClient: makeOkClient() as never,
      ...overrides,
    });

    // 1. Valid on-chain receipt + owner + verified origin -> enqueues toast and dispatches desktop notification once.
    const toasts: string[] = [];
    const notifications: string[] = [];
    const notified = new Set<string>();
    const okRes = await handleVaultHeartbeatExecution({
      config: hederaTestnetConfig,
      vault: VAULT,
      execution: exec,
      originVerified: true,
      getContext: () => baseCtx(),
      isActive: () => true,
      notifiedTxIds: notified,
      onToast: (t) => toasts.push(t.sentence),
      onNotify: (t) => notifications.push(t.sentence),
      readPermission: () => "granted",
    });
    expect(okRes).toBe("verified");
    expect(toasts).toEqual(["Trench Digger bought 0.0002 tWBTC for 10 tUSDC"]);
    expect(notifications).toEqual(["Trench Digger bought 0.0002 tWBTC for 10 tUSDC"]);

    // 2. Forged or mismatched execution (spoofed amountOut) -> fails closed: NO toast, NO notification.
    const forgedToasts: string[] = [];
    const forgedNotifications: string[] = [];
    const forgedRes = await handleVaultHeartbeatExecution({
      config: hederaTestnetConfig,
      vault: VAULT,
      execution: { ...exec, amountOut: "999999999" },
      originVerified: true,
      getContext: () => baseCtx(),
      isActive: () => true,
      notifiedTxIds: new Set(),
      onToast: (t) => forgedToasts.push(t.sentence),
      onNotify: (t) => forgedNotifications.push(t.sentence),
      readPermission: () => "granted",
    });
    expect(forgedRes).toBe("rejected");
    expect(forgedToasts).toEqual([]);
    expect(forgedNotifications).toEqual([]);

    // 3. Wrong vault emitter in receipt log -> fails closed: NO toast, NO notification.
    const wrongVaultClient = {
      getTransactionReceipt: vi.fn(async () => ({
        status: "success" as const,
        transactionHash: exec.txHash,
        blockNumber: BigInt(exec.block),
        logs: [makeExecutedLog(exec, OPERATOR, false)],
      })),
    };
    const wrongVaultToasts: string[] = [];
    const wrongVaultRes = await handleVaultHeartbeatExecution({
      config: hederaTestnetConfig,
      vault: VAULT,
      execution: exec,
      originVerified: true,
      getContext: () => baseCtx({ publicClient: wrongVaultClient as never }),
      isActive: () => true,
      notifiedTxIds: new Set(),
      onToast: (t) => wrongVaultToasts.push(t.sentence),
      onNotify: () => {
        throw new Error("should not notify on wrong emitter");
      },
      readPermission: () => "granted",
    });
    expect(wrongVaultRes).toBe("rejected");
    expect(wrongVaultToasts).toEqual([]);

    // 4. Non-owner viewer -> skipped immediately (no RPC call, no toast, no notification).
    const nonOwnerClient = makeOkClient();
    const nonOwnerToasts: string[] = [];
    const nonOwnerRes = await handleVaultHeartbeatExecution({
      config: hederaTestnetConfig,
      vault: VAULT,
      execution: exec,
      originVerified: true,
      getContext: () => baseCtx({ isOwner: false, publicClient: nonOwnerClient as never }),
      isActive: () => true,
      notifiedTxIds: new Set(),
      onToast: (t) => nonOwnerToasts.push(t.sentence),
      onNotify: () => {
        throw new Error("should not notify non-owner");
      },
      readPermission: () => "granted",
    });
    expect(nonOwnerRes).toBe("skipped");
    expect(nonOwnerClient.getTransactionReceipt).not.toHaveBeenCalled();
    expect(nonOwnerToasts).toEqual([]);

    // 5. Wallet disconnects / switches away from owner while receipt verification is in flight -> fails closed.
    let dynamicOwner = true;
    const midFlightClient = {
      getTransactionReceipt: vi.fn(async () => {
        dynamicOwner = false;
        return {
          status: "success" as const,
          transactionHash: exec.txHash,
          blockNumber: BigInt(exec.block),
          logs: [validLog],
        };
      }),
    };
    const midFlightToasts: string[] = [];
    const midFlightRes = await handleVaultHeartbeatExecution({
      config: hederaTestnetConfig,
      vault: VAULT,
      execution: exec,
      originVerified: true,
      getContext: () => baseCtx({ isOwner: dynamicOwner, publicClient: midFlightClient as never }),
      isActive: () => true,
      notifiedTxIds: new Set(),
      onToast: (t) => midFlightToasts.push(t.sentence),
      onNotify: () => {
        throw new Error("should not notify after owner disconnect");
      },
      readPermission: () => "granted",
    });
    expect(midFlightRes).toBe("rejected");
    expect(midFlightToasts).toEqual([]);

    // 6. RPC failure (getTransactionReceipt rejects) -> fails closed: NO toast, NO notification.
    const rpcFailClient = {
      getTransactionReceipt: vi.fn(async () => {
        throw new Error("RPC timeout");
      }),
    };
    const rpcFailToasts: string[] = [];
    const rpcFailRes = await handleVaultHeartbeatExecution({
      config: hederaTestnetConfig,
      vault: VAULT,
      execution: exec,
      originVerified: true,
      getContext: () => baseCtx({ publicClient: rpcFailClient as never }),
      isActive: () => true,
      notifiedTxIds: new Set(),
      onToast: (t) => rpcFailToasts.push(t.sentence),
      onNotify: () => {
        throw new Error("should not notify on RPC failure");
      },
      readPermission: () => "granted",
    });
    expect(rpcFailRes).toBe("rejected");
    expect(rpcFailToasts).toEqual([]);

    // 7. Hosted plan without browser-verified settings hash -> neutral "Hosted plan" toast, no desktop notification.
    const unverifiedSettingsToasts: string[] = [];
    const unverifiedSettingsNotifs: string[] = [];
    const unverifiedSettingsRes = await handleVaultHeartbeatExecution({
      config: hederaTestnetConfig,
      vault: VAULT,
      execution: exec,
      originVerified: true,
      getContext: () => baseCtx({ verifiedSettingsHash: undefined }),
      isActive: () => true,
      notifiedTxIds: new Set(),
      onToast: (t) => unverifiedSettingsToasts.push(t.sentence),
      onNotify: (t) => unverifiedSettingsNotifs.push(t.sentence),
      readPermission: () => "granted",
    });
    expect(unverifiedSettingsRes).toBe("verified");
    expect(unverifiedSettingsToasts).toEqual(["Hosted plan bought 0.0002 tWBTC for 10 tUSDC"]);
    expect(unverifiedSettingsNotifs).toEqual([]);

    // 8. Source wiring checks: VaultScreen routes all trade toast enqueues through handleVaultHeartbeatExecution,
    // and SettingsScreen reads browser notification permission via useSyncExternalStore (hydration-safe).
    const vaultScreenSrc = readFileSync(path.resolve(process.cwd(), "src/screens/VaultScreen.tsx"), "utf8");
    expect(vaultScreenSrc).toContain("void handleVaultHeartbeatExecution(");
    expect(vaultScreenSrc).toContain("if (!scope.isOwner || !hasPublicClient) return;");
    const settingsScreenSrc = readFileSync(path.resolve(process.cwd(), "src/screens/SettingsScreen.tsx"), "utf8");
    expect(settingsScreenSrc).toContain("useSyncExternalStore(");
    expect(settingsScreenSrc).not.toMatch(/useState<BrowserNotificationPermission>\(\(\) =>\s*readNotificationPermission/);
  });
});
