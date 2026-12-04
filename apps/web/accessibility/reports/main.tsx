/**
 * Test-only page for ../farmhand-reports.py. It mounts the app's real ActivityList, so the Farmhand reports
 * section runs useReports, signature checks, ReportEntry and the proof dialog exactly as the /activity route does.
 * The Python test serves every fixture. This file holds no report data.
 */
import { createRoot } from "react-dom/client";
import type { Address, Hex } from "viem";
import { Providers } from "@/app/providers";
import { ActivityList } from "@/components/ActivityList";
import { baseConfig } from "@/config/chains";
import type { ActivityItem, GrantView, VaultState } from "@/lib/chainReads";
import "@/styles/base.css";
import "@/styles/flows.css";
import "@/styles/workspace.css";
import "@/styles/components.css";
import "@/styles/app.css";
import "@/styles/ledger.css";

type Fixture = {
  vault: Address; owner: Address; operator: Address; adapter: Address; tokenIn: Address; tokenOut: Address;
  executed?: { transactionHash: Hex; blockNumber: string; amountIn: string; amountOut: string; minAmountOut: string; routeHash: Hex };
};

async function main() {
  const scenario = new URLSearchParams(location.search).get("scenario") ?? "";
  const fixture = await (await fetch(`./fixture/${encodeURIComponent(scenario)}.json`)).json() as Fixture;
  const config = { ...baseConfig, indexerUrl: new URL(`./indexer/${encodeURIComponent(scenario)}/`, location.href).href };
  const grant: GrantView = {
    id: 1n, operator: fixture.operator, adapter: fixture.adapter, tokenIn: fixture.tokenIn, tokenOut: fixture.tokenOut,
    maxAmountPerTrade: 25_000_000n, totalBudget: 100_000_000n, spent: 25_000_000n, expiry: 1_830_000_000n, revoked: false,
    maxExecutionsPerWindow: 4, windowSeconds: 86_400, windowStart: 0n, executionsInWindow: 0, remaining: 4n, windowResetsAt: 0n,
  };
  const state: VaultState = {
    address: fixture.vault, owner: fixture.owner, nextGrantId: 2n, grants: [grant], omittedGrants: 0n,
    tokens: [], adapters: [{ address: fixture.adapter, enabled: true }], nowSeconds: BigInt(Math.floor(Date.now() / 1000)),
  };
  const items: ActivityItem[] = fixture.executed ? [{
    kind: "Executed", blockNumber: BigInt(fixture.executed.blockNumber), logIndex: 0, transactionHash: fixture.executed.transactionHash,
    args: {
      grantId: 1n, operator: fixture.operator, tokenIn: fixture.tokenIn, tokenOut: fixture.tokenOut,
      amountIn: BigInt(fixture.executed.amountIn), amountOut: BigInt(fixture.executed.amountOut),
      minAmountOut: BigInt(fixture.executed.minAmountOut), routeHash: fixture.executed.routeHash,
    },
  }] : [];
  createRoot(document.getElementById("root")!).render(
    <Providers>
      <main className="app-main">
        <ActivityList items={items} chainItems={items} state={state} config={config} />
      </main>
    </Providers>,
  );
}

void main();
