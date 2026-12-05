"use client";

import { useCallback, useState } from "react";
import { usePublicClient } from "wagmi";
import type { ChainConfig } from "@/config/chains";
import { runBreakChecks, type BreakReport } from "@/lib/breakIt";
import type { GrantView, VaultState } from "@/lib/chainReads";
import { errorMessage } from "@/lib/errors";
import { shortAddress } from "@/lib/format";
import { grantStatus } from "@/lib/policy";
import { symbolOf } from "@/lib/tokens";
import { Notice, PoliteStatus } from "../ui";

const STATUS_NOTE: Record<Exclude<ReturnType<typeof grantStatus>, "active">, string> = {
  revoked: "This grant is revoked. The vault blocks every trade under it, so each trade check shows that first.",
  expired: "This grant has expired. The vault blocks every trade under it, so each trade check shows that first.",
};

/** Active grants first, then the rest, newest first within each group. */
function orderGrants(grants: readonly GrantView[], nowSeconds: bigint): GrantView[] {
  const active = grants.filter((g) => grantStatus(g, nowSeconds) === "active");
  const ended = grants.filter((g) => grantStatus(g, nowSeconds) !== "active");
  return [...active, ...ended];
}

/**
 * Try to break it: read-only eth_call simulations as a grant's operator against the live vault, through the app's
 * public client. No wallet, no signature, no gas. Each result is decoded from what the chain returns.
 */
export function BreakItPanel({ config, state, initialGrantId }: { config: ChainConfig; state: VaultState; initialGrantId?: bigint }) {
  const client = usePublicClient({ chainId: config.id });
  const grants = orderGrants(state.grants, state.nowSeconds);
  const [grantId, setGrantId] = useState<bigint | undefined>(
    () => grants.find((g) => g.id === initialGrantId)?.id ?? grants[0]?.id,
  );
  const grant = grants.find((g) => g.id === grantId) ?? grants[0];
  const [report, setReport] = useState<BreakReport>();
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<string>();

  const run = useCallback(async (target: GrantView | undefined) => {
    if (!client || !target) return;
    setRunning(true);
    setFailure(undefined);
    try {
      const balance = state.tokens.find((t) => t.address.toLowerCase() === target.tokenIn.toLowerCase())?.balance;
      setReport(await runBreakChecks({
        client, vault: state.address, grant: target, config, nowSeconds: state.nowSeconds, vaultBalance: balance, tokens: state.tokens,
      }));
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setRunning(false);
    }
  }, [client, config, state.address, state.nowSeconds, state.tokens]);

  if (!grant) return null;
  const status = grantStatus(grant, state.nowSeconds);
  const shown = report && report.grantId === grant.id ? report : undefined;

  return (
    <details
      className="permit-layer ff-break"
      onToggle={(event) => {
        if (event.currentTarget.open && !shown && !running) void run(grant);
      }}
    >
      <summary>Try to break it</summary>
      <div className="permit-layer-body stack">
        <p className="small muted">
          Each check calls this vault as the grant’s operator {shortAddress(grant.operator)} with eth_call. Nothing is
          signed or sent, and no wallet is needed.
        </p>
        {grants.length > 1 && (
          <label className="field">
            <span>Grant to test</span>
            <select
              value={grant.id.toString()}
              disabled={running}
              onChange={(event) => {
                const next = grants.find((g) => g.id.toString() === event.target.value);
                setGrantId(next?.id);
                void run(next);
              }}
            >
              {grants.map((g) => (
                <option key={g.id.toString()} value={g.id.toString()}>
                  {`#${g.id} · ${symbolOf(state, g.tokenIn, config)} → ${symbolOf(state, g.tokenOut, config)} · ${grantStatus(g, state.nowSeconds)}`}
                </option>
              ))}
            </select>
          </label>
        )}
        {status !== "active" && <Notice kind="info">{STATUS_NOTE[status]}</Notice>}
        <PoliteStatus>{running ? "Running the checks." : shown ? "Checks finished." : ""}</PoliteStatus>
        {running && !shown && <p className="small muted">Running the checks…</p>}
        {failure && <Notice kind="warning">Could not run the checks: {failure}</Notice>}
        {shown && (
          <ul className="ff-break-list" aria-label="Check results" data-break-results>
            {shown.results.map((result) => (
              <li key={result.id} data-outcome={result.outcome} data-check={result.id}>
                <p className="small">{result.label}</p>
                <div>
                  <p className="ff-break-result">{result.line}</p>
                  {result.detail && <p className="small muted mono break">{result.detail}</p>}
                </div>
              </li>
            ))}
          </ul>
        )}
        {shown && (
          <p className="small muted">
            Grant #{shown.grantId.toString()}
            {shown.blockNumber !== undefined ? ` · checked at block ${shown.blockNumber.toString()}` : ""} · {config.name}
          </p>
        )}
        {shown?.results.some((r) => r.outcome === "unexpected") && (
          <Notice kind="danger">A check that should be blocked would succeed. Revoke this grant and review it.</Notice>
        )}
        <div className="actions">
          <button type="button" className="btn btn-secondary btn-small" disabled={running || !client} onClick={() => void run(grant)}>
            {running ? "Checking…" : shown ? "Run again" : "Run the checks"}
          </button>
        </div>
      </div>
    </details>
  );
}
