import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import type { GrantView, VaultState } from "@/lib/chainReads";
import { formatUtc } from "@/lib/format";
import { grantPermitProtection, protectionText, storedPermitSentence } from "@/lib/permit";
import { grantAuthority, grantStatus } from "@/lib/policy";
import { amountText, tokenMeta } from "@/lib/tokens";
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
export function GrantPermit({ grant, config, state, compact = false }: {
  grant: GrantView; config: ChainConfig; state: VaultState; compact?: boolean;
}) {
  const status = grantStatus(grant, state.nowSeconds);
  const adapterEnabled = state.adapters.some((adapter) => adapter.enabled && adapter.address.toLowerCase() === grant.adapter.toLowerCase());
  const protection = grantPermitProtection(grant, state);
  const input = tokenMeta(state, grant.tokenIn, config);
  const authority = grantAuthority(grant);
  const inactive = status !== "active" ? `Grant ${status}: no further executions`
    : adapterEnabled ? undefined : "Adapter disabled: no executions until it is enabled";

  return (
    <>
      <div className="read-permit-copy">
        {compact ? (
          <dl className="farm-permit-facts">
            <div><dt>Per-trade cap</dt><dd>{amountText(grant.maxAmountPerTrade, input)}</dd></div>
            <div><dt>Expiry (UTC)</dt><dd>{formatUtc(grant.expiry).replace("T", " ").replace(/Z$/, "")}</dd></div>
          </dl>
        ) : (
          <p>{status !== "active" && <strong>Previously granted: </strong>}{storedPermitSentence("The operator", grant, state, config)}</p>
        )}
        <p className={`small ${protection.kind === "unprotected" ? "permit-unprotected" : "muted"}`}>{protectionText(protection)}</p>
      </div>
      {authority.historical ? (
        <p className="small muted">Historical spend: {amountText(authority.spent, input)}. This permit can no longer trade.</p>
      ) : (
        <div className="ws-grant-meter read-permit-meter">
          <BudgetMeter used={grant.spent} limit={grant.totalBudget} decimals={input.decimals} symbol={input.symbol} label="Cumulative spend on this grant" />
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
