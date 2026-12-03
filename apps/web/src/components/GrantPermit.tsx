import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import type { GrantView, VaultState } from "@/lib/chainReads";
import { activeGrants } from "@/lib/fieldStatus";
import { grantPermitProtection, protectionText, storedPermitSentence } from "@/lib/permit";
import { grantStatus } from "@/lib/policy";
import { tokenMeta } from "@/lib/tokens";
import { vaultHref } from "./FarmContext";
import { BudgetMeter, ExecutionsMeter } from "./ui";

type PermitDestination = "inspect" | "pause" | "change" | "activity";

export function permitHref(vault: Address, permit: bigint, destination: PermitDestination = "inspect"): string {
  const tab = destination === "activity" ? "activity" : "permissions";
  const action = destination === "pause" || destination === "change" ? `&action=${destination}` : "";
  return `${vaultHref("/vault", vault)}&tab=${tab}&permit=${permit}${action}`;
}

export function fieldHasUnprotectedPermit(state: VaultState) {
  return activeGrants(state).some((grant) => grantPermitProtection(grant, state).kind === "unprotected");
}

/** The same chain-read terms and usage appear on both a field and its vault. */
export function GrantPermit({ grant, config, state }: { grant: GrantView; config: ChainConfig; state: VaultState }) {
  const status = grantStatus(grant, state.nowSeconds);
  const adapterEnabled = state.adapters.some((adapter) => adapter.enabled && adapter.address.toLowerCase() === grant.adapter.toLowerCase());
  const protection = grantPermitProtection(grant, state);
  const input = tokenMeta(state, grant.tokenIn, config);
  const inactive = status !== "active" ? `Grant ${status}: no further executions`
    : adapterEnabled ? undefined : "Adapter disabled: no executions until it is enabled";

  return (
    <>
      <div className="read-permit-copy">
        <p>{status !== "active" && <strong>Previously granted: </strong>}{storedPermitSentence("The operator", grant, state, config)}</p>
        <p className={`small ${protection.kind === "unprotected" ? "permit-unprotected" : "muted"}`}>{protectionText(protection)}</p>
      </div>
      <div className="ws-grant-meter read-permit-meter">
        <BudgetMeter used={grant.spent} limit={grant.totalBudget} decimals={input.decimals} symbol={input.symbol} label="Cumulative spend on this grant" />
        <ExecutionsMeter
          remaining={grant.remaining}
          max={grant.maxExecutionsPerWindow}
          windowSeconds={grant.windowSeconds}
          windowResetsAt={grant.windowResetsAt}
          nowSeconds={state.nowSeconds}
          inactive={inactive}
        />
      </div>
    </>
  );
}
