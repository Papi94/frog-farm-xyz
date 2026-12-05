import { GRANT_INVALIDATED_TEXT } from "./vaultSafety";
import type { Address, Hex } from "viem";
import type { ActivityItem } from "./chainReads";
import { formatBps, formatDuration, formatUtc, shortAddress } from "./format";
import { amountText, type TokenMeta } from "./tokens";

export type ActivityFilter = "all" | "swaps" | "grants" | "revocations" | "settings" | "owner" | "transfers";

export const ACTIVITY_FILTERS: { id: ActivityFilter; label: string; kinds: ActivityItem["kind"][] }[] = [
  { id: "all", label: "All activity", kinds: [] },
  { id: "transfers", label: "Inbound token transfers", kinds: ["TokenReceived"] },
  { id: "swaps", label: "Executed swaps", kinds: ["Executed"] },
  { id: "grants", label: "Grants and rate limits", kinds: ["GrantCreated", "GrantRateLimitSet"] },
  { id: "revocations", label: "Revocations", kinds: ["GrantRevoked", "GrantInvalidated"] },
  { id: "settings", label: "Token and adapter settings", kinds: ["TokenSet", "AdapterSet"] },
  { id: "owner", label: "Withdrawals and owner calls", kinds: ["Withdrawn", "OwnerCallExecuted"] },
];

export interface ActivityText {
  title: string;
  summary: string;
  label: string;
  kind: "success" | "info" | "warning" | "danger" | "neutral";
  icon: "check" | "permit" | "leaf" | "lock" | "tools" | "wallet" | "alert" | "clock";
}

/** Plain-language description of one vault event. Raw arguments stay available in the inspector. */
export function describeActivity(a: ActivityItem, meta: (token: Address) => TokenMeta): ActivityText {
  const arg = a.args;
  const id = typeof arg.grantId === "bigint" ? `#${arg.grantId}` : "";
  switch (a.kind) {
    case "Executed": {
      const tIn = meta(arg.tokenIn as Address);
      const tOut = meta(arg.tokenOut as Address);
      return {
        title: `${amountText(arg.amountIn as bigint, tIn)} → ${amountText(arg.amountOut as bigint, tOut)}`,
        summary: `Grant ${id}${typeof arg.operator === "string" ? ` by operator ${shortAddress(arg.operator)}` : ""}; enforced minimum ${amountText(arg.minAmountOut as bigint, tOut)}`,
        label: "Executed",
        kind: "success",
        icon: "check",
      };
    }
    case "GrantCreated": {
      const tIn = meta(arg.tokenIn as Address);
      const tOut = meta(arg.tokenOut as Address);
      return {
        title: `Grant ${id}: ${tIn.symbol} → ${tOut.symbol}`,
        summary: `${amountText(arg.maxAmountPerTrade as bigint, tIn)} per trade, ${amountText(arg.totalBudget as bigint, tIn)} budget, expires ${formatUtc(arg.expiry as bigint)}; operator ${shortAddress(String(arg.operator))}`,
        label: "Granted",
        kind: "info",
        icon: "permit",
      };
    }
    case "GrantRateLimitSet":
      return {
        title: `Rate limit for grant ${id}`,
        summary: `At most ${arg.maxExecutionsPerWindow} executions per ${formatDuration(Number(arg.windowSeconds))} window`,
        label: "Rate limit",
        kind: "info",
        icon: "clock",
      };
    case "GrantInvalidated":
      return { title: GRANT_INVALIDATED_TEXT, summary: `Grant ${id} cannot trade again.`, label: "Cancelled", kind: "danger", icon: "lock" };
    case "GrantRevoked":
      return {
        title: `Grant ${id} revoked`,
        summary: "Every later execution with this grant is blocked. Earlier swaps stay in the record.",
        label: "Revoked",
        kind: "danger",
        icon: "lock",
      };
    case "TokenSet": {
      const t = meta(arg.token as Address);
      const disabled = arg.oracleCheckDisabled === true;
      return {
        title: `${t.symbol} ${arg.allowed ? "whitelisted" : "removed from the whitelist"}`,
        summary: !arg.allowed
          ? "Grants can no longer use this token."
          : disabled
            ? "Price check off: the vault sets no oracle floor for this token. Farmhands bound each trade by a fresh venue quote less your slippage limit."
            : `Oracle checked by ${shortAddress(String(arg.feed))}, spread ${formatBps(Number(arg.maxSpreadBps))}, max feed age ${formatDuration(Number(arg.maxStaleness))}`,
        label: disabled ? "Price check off" : "Token set",
        kind: disabled ? "warning" : "neutral",
        icon: disabled ? "alert" : "leaf",
      };
    }
    case "AdapterSet":
      return {
        title: `Adapter ${arg.enabled ? "enabled" : "disabled"}`,
        summary: `${shortAddress(String(arg.adapter))}${arg.enabled ? "" : ": grants using it cannot execute"}`,
        label: arg.enabled ? "Adapter on" : "Adapter off",
        kind: arg.enabled ? "neutral" : "warning",
        icon: "tools",
      };
    case "TokenReceived": {
      const token = meta(arg.token as Address);
      return {
        title: `Received ${amountText(arg.value as bigint, token)}`,
        summary: `From ${shortAddress(String(arg.from))}`,
        label: "Token received",
        kind: "success",
        icon: "wallet",
      };
    }
    case "Withdrawn": {
      const t = meta(arg.token as Address);
      return {
        title: `Withdrew ${amountText(arg.amount as bigint, t)}`,
        summary: `To ${shortAddress(String(arg.to))}`,
        label: "Withdrawn",
        kind: "neutral",
        icon: "wallet",
      };
    }
    case "OwnerCallExecuted":
      return {
        title: `Owner call to ${shortAddress(String(arg.target))}`,
        summary: `Selector ${(arg.selector as Hex) ?? "0x00000000"}${arg.value === undefined ? "" : `, value ${String(arg.value)} wei`}`,
        label: "Owner call",
        kind: "warning",
        icon: "alert",
      };
  }
}
