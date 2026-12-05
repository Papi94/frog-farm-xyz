import { decodeEventLog, type Address, type Hex, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import { formatFarmhandName } from "@/components/money/format";
import { explorerUrl } from "@/components/ui";
import type { ActivityTokenMeta } from "@/components/vault/VaultActivityFeed";
import { resolveTradeSide } from "@/components/vault/vaultAdapters";
import type { ChainConfig } from "@/config/chains";
import { formatTokenAmount, shortAddress } from "@/lib/format";
import type {
  Heartbeat,
  HeartbeatExecution,
  VaultSummaryPlan,
} from "@/lib/indexer/generated";

export const TRADE_NOTIFICATIONS_PREF_KEY = "frogfarm:pref:trade-notifications";

export type BrowserNotificationPermission = "granted" | "denied" | "default" | "unsupported";

export interface BrowserNotificationApi {
  readonly permission: NotificationPermission;
  requestPermission: () => Promise<NotificationPermission>;
}

export interface TradeToastItem {
  readonly id: string;
  readonly chainId: number;
  readonly vault: Address;
  readonly txHash: Hex;
  readonly block: number;
  readonly blockTime: string;
  readonly agentName: string;
  readonly sentence: string;
  readonly explorerLabel: string;
  readonly explorerUrl?: string;
}

export interface TradeToastTracker {
  readonly initializedScopes: ReadonlySet<string>;
  readonly seenTxKeys: ReadonlySet<string>;
  readonly highestBlockByScope: ReadonlyMap<string, number>;
}

export function createTradeToastTracker(): TradeToastTracker {
  return {
    initializedScopes: new Set<string>(),
    seenTxKeys: new Set<string>(),
    highestBlockByScope: new Map<string, number>(),
  };
}

function scopeKeyFor(chainId: number, vault: string): string {
  return `${chainId}:${vault.toLowerCase()}`;
}

export function tradeToastId(chainId: number, vault: string, txHash: string): string {
  return `${scopeKeyFor(chainId, vault)}:${txHash.toLowerCase()}`;
}

/** Human-readable explorer label for tx links: HashScan on Hedera, BaseScan on Base. */
export function explorerNameForChain(config: ChainConfig): string {
  const defaultExplorer = config.chain.blockExplorers?.default;
  const rawName = defaultExplorer?.name?.trim();
  if (rawName) {
    const lower = rawName.toLowerCase();
    if (lower.includes("hashscan")) return "HashScan";
    if (lower.includes("basescan")) return "BaseScan";
    return rawName;
  }
  const rawUrl = defaultExplorer?.url?.toLowerCase() ?? "";
  if (rawUrl.includes("hashscan")) return "HashScan";
  if (rawUrl.includes("basescan")) return "BaseScan";
  return "Block explorer";
}

/**
 * Resolves the agent name shown in a trade toast without inventing unverified Farmhand identities.
 */
export function resolveTradeToastAgentName(input: {
  plan?: Pick<VaultSummaryPlan, "farmhand" | "kind" | "settingsStatus"> | null;
  heartbeatPlanKind?: Heartbeat["planKind"];
  heartbeatSettingsStatus?: Heartbeat["settingsStatus"];
}): string {
  if (input.plan) {
    return formatFarmhandName(input.plan.farmhand, input.plan.kind, input.plan.settingsStatus);
  }
  if (input.heartbeatPlanKind === "byo") {
    return "Your own agent";
  }
  return "Hosted plan";
}

function formatExactExecutionAmount(
  raw: string,
  tokenAddress: string,
  tokens: readonly ActivityTokenMeta[],
): string {
  const meta = tokens.find((token) => token.address.toLowerCase() === tokenAddress.toLowerCase());
  const symbol = meta?.symbol ?? shortAddress(tokenAddress);
  if (meta?.decimals !== undefined) {
    try {
      return formatTokenAmount(BigInt(raw), meta.decimals, symbol);
    } catch {
      return `${raw} raw ${symbol}`;
    }
  }
  return `${raw} raw ${symbol}`;
}

/**
 * Formats an indexer heartbeat execution into a plain-English trade toast using exact BigInt amounts.
 */
export function formatTradeToastEvent(input: {
  config: ChainConfig;
  vault: Address;
  execution: HeartbeatExecution;
  tokens: readonly ActivityTokenMeta[];
  plan?: Pick<VaultSummaryPlan, "farmhand" | "kind" | "settingsStatus" | "grants" | "assets"> | null;
  heartbeatPlanKind?: Heartbeat["planKind"];
  heartbeatSettingsStatus?: Heartbeat["settingsStatus"];
}): TradeToastItem {
  const { config, vault, execution, tokens, plan, heartbeatPlanKind, heartbeatSettingsStatus } = input;
  const agentName = resolveTradeToastAgentName({
    plan,
    heartbeatPlanKind,
    heartbeatSettingsStatus,
  });
  const inLabel = formatExactExecutionAmount(execution.amountIn, execution.tokenIn, tokens);
  const outLabel = formatExactExecutionAmount(execution.amountOut, execution.tokenOut, tokens);
  const side = resolveTradeSide({
    grantId: execution.grantId,
    tokenIn: execution.tokenIn,
    tokenOut: execution.tokenOut,
    config,
    plan,
    stableAddress: config.stockTrader?.stableToken,
  });
  const sentence =
    side === "buy"
      ? `${agentName} bought ${outLabel} for ${inLabel}`
      : side === "sell"
        ? `${agentName} sold ${inLabel} for ${outLabel}`
        : `${agentName} swapped ${inLabel} for ${outLabel}`;

  return {
    id: tradeToastId(config.id, vault, execution.txHash),
    chainId: config.id,
    vault,
    txHash: execution.txHash,
    block: execution.block,
    blockTime: execution.blockTime,
    agentName,
    sentence,
    explorerLabel: explorerNameForChain(config),
    explorerUrl: explorerUrl(config, "tx", execution.txHash),
  };
}

/**
 * Pure monotonic state machine tracking heartbeat latestExecution per vault.
 * Baselines the initial ready snapshot without popping stale toasts, deduplicates per txHash,
 * and ignores regressed block numbers from stale responses.
 */
export function advanceTradeToastTracker(
  tracker: TradeToastTracker,
  input: {
    chainId: number;
    vault: Address;
    execution: HeartbeatExecution | null | undefined;
    heartbeatReady: boolean;
    originVerified: boolean;
  },
): { nextTracker: TradeToastTracker; newExecution: HeartbeatExecution | null } {
  if (!input.heartbeatReady || !input.originVerified) {
    return { nextTracker: tracker, newExecution: null };
  }

  const scopeKey = scopeKeyFor(input.chainId, input.vault);
  const execution = input.execution ?? null;

  // Initial baseline observation for this vault: remember current state without popping an old trade.
  if (!tracker.initializedScopes.has(scopeKey)) {
    const initializedScopes = new Set(tracker.initializedScopes);
    initializedScopes.add(scopeKey);
    const seenTxKeys = new Set(tracker.seenTxKeys);
    const highestBlockByScope = new Map(tracker.highestBlockByScope);
    if (execution) {
      seenTxKeys.add(tradeToastId(input.chainId, input.vault, execution.txHash));
      highestBlockByScope.set(scopeKey, execution.block);
    }
    return {
      nextTracker: { initializedScopes, seenTxKeys, highestBlockByScope },
      newExecution: null,
    };
  }

  if (!execution) {
    return { nextTracker: tracker, newExecution: null };
  }

  const txKey = tradeToastId(input.chainId, input.vault, execution.txHash);
  if (tracker.seenTxKeys.has(txKey)) {
    return { nextTracker: tracker, newExecution: null };
  }

  const prevBlock = tracker.highestBlockByScope.get(scopeKey);
  if (prevBlock !== undefined && execution.block < prevBlock) {
    return { nextTracker: tracker, newExecution: null };
  }

  const seenTxKeys = new Set(tracker.seenTxKeys);
  seenTxKeys.add(txKey);
  const highestBlockByScope = new Map(tracker.highestBlockByScope);
  highestBlockByScope.set(scopeKey, execution.block);

  return {
    nextTracker: {
      initializedScopes: tracker.initializedScopes,
      seenTxKeys,
      highestBlockByScope,
    },
    newExecution: execution,
  };
}

/** Reads the browser's current Notification permission state without ever prompting. */
export function readNotificationPermission(
  api?: Pick<BrowserNotificationApi, "permission"> | null,
): BrowserNotificationPermission {
  const target =
    api !== undefined
      ? api
      : typeof window !== "undefined" && "Notification" in window
        ? window.Notification
        : null;
  if (!target) return "unsupported";
  if (target.permission === "granted" || target.permission === "denied" || target.permission === "default") {
    return target.permission;
  }
  return "unsupported";
}

/**
 * Handles the Settings opt-in switch click. Requests browser permission ONLY inside this explicit
 * user gesture when turning notifications on from the "default" permission state.
 */
export async function toggleTradeNotificationPreference(
  nextEnabled: boolean,
  api?: BrowserNotificationApi | null,
): Promise<{
  enabled: boolean;
  permission: BrowserNotificationPermission;
  feedback?: string;
}> {
  const target =
    api !== undefined
      ? api
      : typeof window !== "undefined" && "Notification" in window
        ? window.Notification
        : null;
  const current = readNotificationPermission(target);

  if (!nextEnabled) {
    return { enabled: false, permission: current };
  }
  if (!target || current === "unsupported") {
    return {
      enabled: false,
      permission: "unsupported",
      feedback: "This browser does not support desktop notifications.",
    };
  }
  if (current === "granted") {
    return { enabled: true, permission: "granted" };
  }
  if (current === "denied") {
    return {
      enabled: false,
      permission: "denied",
      feedback: "Notifications are blocked in your browser settings for this site.",
    };
  }

  try {
    const resolved = await target.requestPermission();
    const permission = readNotificationPermission({ permission: resolved });
    if (permission === "granted") {
      return { enabled: true, permission: "granted" };
    }
    return {
      enabled: false,
      permission,
      feedback:
        permission === "denied"
          ? "Notifications are blocked in your browser settings for this site."
          : "Notification permission was not granted.",
    };
  } catch {
    return {
      enabled: false,
      permission: current,
      feedback: "Could not request browser notification permission.",
    };
  }
}

/**
 * Strict fail-closed gate for in-page trade toasts: shows ONLY when the vault is factory-verified,
 * owned by the connected wallet, and the exact Executed event log is confirmed on-chain by receipt.
 */
export function canShowTradeToast(input: {
  originVerified: boolean;
  isOwner: boolean;
  receiptVerified: boolean;
}): boolean {
  return input.originVerified && input.isOwner && input.receiptVerified;
}

/**
 * Strict gate for browser desktop notifications: fires ONLY when opted in, granted, factory-verified,
 * owned by the connected wallet, verified on-chain by receipt, and never for unverified hosted data.
 */
export function canSendTradeNotification(input: {
  enabled: boolean;
  permission: BrowserNotificationPermission;
  originVerified: boolean;
  isOwner: boolean;
  receiptVerified: boolean;
  settingsVerifiedOrByo: boolean;
}): boolean {
  return (
    input.enabled &&
    input.permission === "granted" &&
    input.originVerified &&
    input.isOwner &&
    input.receiptVerified &&
    input.settingsVerifiedOrByo
  );
}

/**
 * Verifies an indexer-reported heartbeat execution directly against the on-chain transaction receipt
 * and FrogVault Executed event log. Fails closed on any mismatch or RPC error.
 */
export async function verifyExecutionOnChain(
  client: Pick<PublicClient, "getTransactionReceipt">,
  vault: Address,
  execution: HeartbeatExecution,
): Promise<boolean> {
  try {
    const receipt = await client.getTransactionReceipt({ hash: execution.txHash });
    if (receipt.status !== "success") return false;
    if (receipt.transactionHash.toLowerCase() !== execution.txHash.toLowerCase()) return false;
    if (receipt.blockNumber !== BigInt(execution.block)) return false;

    const expectedVault = vault.toLowerCase();
    const expectedGrantId = BigInt(execution.grantId);
    const expectedTokenIn = execution.tokenIn.toLowerCase();
    const expectedTokenOut = execution.tokenOut.toLowerCase();
    const expectedAmountIn = BigInt(execution.amountIn);
    const expectedAmountOut = BigInt(execution.amountOut);
    const expectedMinOut = BigInt(execution.minAmountOut);

    for (const log of receipt.logs) {
      if (log.removed || log.address.toLowerCase() !== expectedVault) continue;
      try {
        const decoded = decodeEventLog({
          abi: frogVaultAbi,
          data: log.data,
          topics: log.topics,
          strict: true,
          eventName: "Executed",
        });
        if (
          decoded.args.grantId === expectedGrantId &&
          decoded.args.tokenIn.toLowerCase() === expectedTokenIn &&
          decoded.args.tokenOut.toLowerCase() === expectedTokenOut &&
          decoded.args.amountIn === expectedAmountIn &&
          decoded.args.amountOut === expectedAmountOut &&
          decoded.args.minAmountOut === expectedMinOut
        ) {
          return true;
        }
      } catch {
        // Ignore unrelated logs in the same transaction receipt.
      }
    }
    return false;
  } catch {
    return false;
  }
}

export type BrowserNotificationConstructor = new (
  title: string,
  options?: NotificationOptions,
) => { onclick: ((this: Notification, ev: Event) => unknown) | null; close?: () => void };

/** Emits a deduplicated client-only browser Notification for a verified trade toast. */
export function dispatchTradeNotification(
  toast: TradeToastItem,
  ctor?: BrowserNotificationConstructor | null,
): { close?: () => void } | null {
  const NotificationCtor =
    ctor !== undefined
      ? ctor
      : typeof window !== "undefined" && "Notification" in window
        ? window.Notification
        : null;
  if (!NotificationCtor) return null;
  try {
    const notification = new NotificationCtor("Frog Farm · On-chain trade", {
      body: toast.sentence,
      tag: toast.id,
    });
    if (toast.explorerUrl && typeof window !== "undefined") {
      const targetUrl = toast.explorerUrl;
      notification.onclick = () => {
        window.open(targetUrl, "_blank", "noopener,noreferrer");
        notification.close?.();
      };
    }
    return notification;
  } catch {
    return null;
  }
}
