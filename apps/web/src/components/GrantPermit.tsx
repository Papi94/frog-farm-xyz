import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import type { GrantView, VaultState } from "@/lib/chainReads";
import { formatUtc } from "@/lib/format";
import { grantPermitProtection, grantPriceCheckText, protectionText, storedPermitSentence } from "@/lib/permit";
import { grantAuthority, grantStatus } from "@/lib/policy";
import { amountText, tokenMeta } from "@/lib/tokens";
import { formatBpsPercent, formatSecondsDuration, formatUtcDay } from "./plan/catalogAdapter";
import { vaultHref } from "./FarmContext";
import { BudgetMeter, ExecutionsMeter } from "./ui";

type PermitDestination = "inspect" | "pause" | "change" | "activity";

export function permitHref(vault: Address, permit: bigint, destination: PermitDestination = "inspect"): string {
  const tab = destination === "activity" ? "activity" : "permissions";
  const action = destination === "pause" || destination === "change" ? `&action=${destination}` : "";
  return `${vaultHref("/vault", vault)}&tab=${tab}&permit=${permit}${action}`;
}

export function fieldHasUnprotectedPermit(state: VaultState) {
  return state.grants.some((grant) => grantPermitProtection(grant, state).kind === "unprotected");
}

/** The same chain-read terms and usage appear on both a field and its vault. */
/** Plain limit lines for one permission: per trade and total, then pace and end date. */
export function permissionLimitLines(grant: GrantView, state: VaultState, config: ChainConfig): [string, string] {
  const input = tokenMeta(state, grant.tokenIn, config);
  const output = tokenMeta(state, grant.tokenOut, config);
  const trades = Number(grant.maxExecutionsPerWindow) === 1 ? "trade" : "trades";
  return [
    `Up to ${amountText(grant.maxAmountPerTrade, input)} per trade for ${output.symbol}. Up to ${amountText(grant.totalBudget, input)} in total.`,
    `Up to ${grant.maxExecutionsPerWindow} ${trades} every ${formatSecondsDuration(grant.windowSeconds)}. Ends ${formatUtcDay(grant.expiry.toString())}.`,
  ];
}

/**
 * The worst case if the agent's key is stolen, from the grant and the vault's own price check. A bad fill shorts the
 * output token, so the loss is stated as value: the rest of the budget's Chainlink value times the pair floor, in USD,
 * rounded up to the cent so it never understates. The same rule covers buys and sells. Null when the price check is
 * off or unknown; without a fresh price it states the floor as a share of each trade instead of a number.
 */
export function worstCaseLine(grant: GrantView, state: VaultState, config: ChainConfig): string | null {
  const protection = grantPermitProtection(grant, state);
  if (protection.kind !== "protected") return null;
  const input = tokenMeta(state, grant.tokenIn, config);
  const output = tokenMeta(state, grant.tokenOut, config);
  const remaining = grant.totalBudget > grant.spent ? grant.totalBudget - grant.spent : 0n;
  const pct = formatBpsPercent(protection.spreadBps);
  const unitUsd = state.tokens.find((token) => token.address.toLowerCase() === grant.tokenIn.toLowerCase())?.unitUsd;
  const lossUsd =
    unitUsd !== undefined && input.decimals !== undefined
      ? worstCaseLossUsd(remaining, input.decimals, unitUsd, protection.spreadBps)
      : undefined;
  const loss =
    lossUsd !== undefined
      ? `so bad fills can cost at most ${lossUsd} at today's Chainlink price, as less ${output.symbol} received`
      : `so each trade can return at most ${pct} less ${output.symbol} than the Chainlink price`;
  return `If this agent's key is stolen: at most ${amountText(remaining, input)} more can be traded, at no worse than ${pct} under Chainlink, ${loss}, plus normal market moves. It cannot withdraw or change its limits.`;
}

/** The USD value of `raw` input at `unitUsd`, times the floor in bps, rounded up to the cent: "$10.00". */
export function worstCaseLossUsd(raw: bigint, decimals: number, unitUsd: number, spreadBps: number): string {
  // Micro-dollars per whole token, then exact integer math from there.
  const unitMicro = BigInt(Math.round(unitUsd * 1_000_000));
  const valueMicro = (raw * unitMicro) / 10n ** BigInt(decimals);
  const lossMicro = valueMicro * BigInt(spreadBps);
  const cents = (lossMicro + 100_000_000n - 1n) / 100_000_000n;
  const dollars = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `$${dollars}.${(cents % 100n).toString().padStart(2, "0")}`;
}

/** How the fixed rate window works, so "4 per 6 hours" and a burst across two windows do not look contradictory. */
export function rateWindowNote(grant: Pick<GrantView, "maxExecutionsPerWindow" | "windowSeconds">): string {
  const max = Number(grant.maxExecutionsPerWindow);
  return `${max} per ${formatSecondsDuration(grant.windowSeconds)}. A window starts at the first trade after the last window ends, so up to ${max * 2} can land close together across two windows.`;
}

export function GrantPermit({ grant, config, state, compact = false, plainLimits = false }: {
  grant: GrantView; config: ChainConfig; state: VaultState; compact?: boolean;
  /** Shows the limits as short plain lines instead of the contract sentence, as on the vault's Permissions tab. */
  plainLimits?: boolean;
}) {
  const status = grantStatus(grant, state.nowSeconds);
  const authority = grantAuthority(grant);
  const retired = status !== "active" || authority.historical;
  const adapterEnabled = state.adapters.some((adapter) => adapter.enabled && adapter.address.toLowerCase() === grant.adapter.toLowerCase());
  const protection = grantPermitProtection(grant, state);
  const input = tokenMeta(state, grant.tokenIn, config);
  const inactive = retired ? `Grant ${status}: no further executions`
    : adapterEnabled ? undefined : "Adapter disabled: no executions until it is enabled";

  return (
    <>
      <div className="read-permit-copy">
        {compact ? (
          <dl className="farm-permit-facts">
            <div><dt>Per-trade cap</dt><dd>{amountText(grant.maxAmountPerTrade, input)}</dd></div>
            <div><dt>Expiry UTC</dt><dd>{formatUtc(grant.expiry).replace("T", " ").replace(/Z$/, "")}</dd></div>
          </dl>
        ) : plainLimits ? (
          <>
            {permissionLimitLines(grant, state, config).map((line, index) => (
              <p key={index}>{index === 0 && retired && <strong>Retired: </strong>}{line}</p>
            ))}
            {!retired && worstCaseLine(grant, state, config) && (
              <p className="small muted">{worstCaseLine(grant, state, config)}</p>
            )}
          </>
        ) : (
          <p>{retired && <strong>Retired contract: </strong>}{storedPermitSentence("The operator", grant, state, config)}</p>
        )}
        <p className="small muted">{plainLimits ? grantPriceCheckText(grant, state, config) : protectionText(protection)}</p>
      </div>
      {retired ? (
        <div className="permit-retired-box" role="note" aria-label={`Retired permit #${grant.id.toString()} summary`}>
          <div className="permit-retired-head">
            <strong>{status === "revoked" ? "Retired · revoked on-chain" : "Retired · permit expired"}</strong>
            <span className="permit-retired-zero">0 trades allowed</span>
          </div>
          <p className="small muted">
            Historical spend: <strong>{amountText(authority.spent, input)}</strong> of {amountText(grant.totalBudget, input)} cap. This permit can no longer trade.
          </p>
        </div>
      ) : (
        <div className="ws-grant-meter read-permit-meter">
          <BudgetMeter used={authority.spent} limit={grant.totalBudget} decimals={input.decimals} symbol={input.symbol} label={plainLimits ? "Used" : "Cumulative spend on this grant"} />
          <ExecutionsMeter
            remaining={authority.remainingExecutions}
            max={grant.maxExecutionsPerWindow}
            windowSeconds={grant.windowSeconds}
            windowResetsAt={authority.windowResetsAt}
            nowSeconds={state.nowSeconds}
            inactive={inactive}
            fullReset={compact}
          />
        </div>
      )}
    </>
  );
}
