"use client";

import Link from "next/link";
import type { Address } from "viem";
import { useFarm, useSelectedVault, vaultHref } from "@/components/FarmContext";
import { useAdapterToggle } from "@/components/ownerActions";
import { AddressText, FieldPlaque, Kv, Notice, OwnerNote, PageHeading, Status } from "@/components/ui";
import { OwnerActionNote, useVaultScope, type VaultScope } from "@/components/VaultGate";
import type { AdapterInfo, ChainConfig } from "@/config/chains";
import { knownAdapters } from "@/lib/adapters";
import { encodeV4PoolKey, hasHooks, isDynamicFee, routeHash } from "@/lib/route";
import { symbolOf } from "@/lib/tokens";

export function AdaptersScreen() {
  const scope = useVaultScope();
  const { config } = useFarm();
  const { vault } = useSelectedVault();
  const toggle = useAdapterToggle(scope);
  const adapters = knownAdapters(config);
  const state = scope.verified ? scope.state.data : undefined;
  const enabledOf = (a: Address) => state?.adapters.find((x) => x.address.toLowerCase() === a.toLowerCase())?.enabled;

  return (
    <>
      <PageHeading
        eyebrow="The tool shed"
        title="Approved tools. Specific jobs."
        description="Adapters expose typed swaps through explicitly configured deployments. The owner decides which adapters each vault enables, and each grant pins its exact route."
      />
      {vault && <FieldPlaque name={scope.name} config={config} />}
      {vault && <OwnerActionNote scope={scope} />}
      {vault && scope.origin.data?.status === "unverified" && <Notice kind="danger">{scope.origin.data.reason} Adapter changes are not offered.</Notice>}
      <div className="flow-adapter-stack">
        {adapters.length === 0 && <Notice kind="warning">No adapter deployment is configured for {config.name}. Set the adapter address variables (see .env.example).</Notice>}
        {adapters.map((a) => (
          <AdapterCard key={a.address} adapter={a} config={config} enabled={enabledOf(a.address)} scope={scope} onToggle={toggle.open} />
        ))}
        {config.uniswapV4 && !adapters.some((a) => a.kind === "uniswap-v4") && <V4Reference config={config} />}
        <section className="card flow-adapter-card flow-future-adapter">
          <div className="flow-adapter-logo kyber-logo">K</div>
          <div className="flow-adapter-content">
            <div className="card-head">
              <div>
                <h2>KyberSwap</h2>
                <p className="small muted">Aggregator · follow-on integration</p>
              </div>
              <Status label="Pending review" kind="warning" />
            </div>
            <p>
              Before enabling an aggregator, each supported route needs review: how it sets the recipient, uses allowances and builds calldata. A route is
              enabled only if the adapter can enforce the vault&apos;s recipient, input bounds and output floor.
            </p>
            <Kv
              rows={[
                ["Chain configuration", "Not approved"],
                ["Deployment", "Not selected"],
                ["Allowed routes", "None approved"],
              ]}
            />
            <button type="button" className="btn btn-secondary" disabled>
              Available after review
            </button>
          </div>
        </section>
      </div>
      {toggle.dialog}
      <div className="grid-2">
        <section className="card">
          <span className="eyebrow">Owner approval</span>
          <h3>Enabling is a deliberate choice.</h3>
          <p className="muted">
            <code>setAdapter</code> is owner-only. Enabling an adapter grants nothing by itself; disabling it stops every grant that uses it at once.
          </p>
        </section>
        <section className="card">
          <span className="eyebrow">Route hashes</span>
          <h3>Grants pin exact routes.</h3>
          <p className="muted">The vault forwards only routes whose keccak256 hash the owner granted. A v4 route hash is the pool id, so it pins fee and hooks.</p>
        </section>
      </div>
      <OwnerNote />
    </>
  );
}

function AdapterCard({
  adapter,
  config,
  enabled,
  scope,
  onToggle,
}: {
  adapter: AdapterInfo;
  config: ChainConfig;
  enabled?: boolean;
  scope: VaultScope;
  onToggle: (adapter: Address, enabled: boolean) => void;
}) {
  const logo = adapter.kind === "oracle-swap" ? "O" : "U";
  return (
    <section className="card flow-adapter-card">
      <div className={`flow-adapter-logo ${adapter.kind === "oracle-swap" ? "kyber-logo" : "uniswap-logo"}`}>{logo}</div>
      <div className="flow-adapter-content">
        <div className="card-head">
          <div>
            <h2>{adapter.label}</h2>
            <p className="small muted">
              {adapter.kind === "uniswap-v3" && "Typed swap adapter · SwapRouter02 exactInput"}
              {adapter.kind === "uniswap-v4" && "Typed swap adapter · PoolManager unlock and swap (no Universal Router, no Permit2)"}
              {adapter.kind === "oracle-swap" && "Testnet demo adapter · fills from its own inventory at the Chainlink price"}
            </p>
          </div>
          <div className="flow-tags">
            <Status label={adapter.demoOnly ? "Testnet demo only" : "Configured deployment"} kind={adapter.demoOnly ? "warning" : "success"} />
            {enabled !== undefined && <Status label={enabled ? "Enabled for this vault" : "Disabled for this vault"} kind={enabled ? "info" : "neutral"} />}
          </div>
        </div>
        <Kv
          rows={[
            ["Chain", `${config.name} · ${config.id}`],
            ["Adapter deployment", <AddressText key="a" config={scope.demo ? undefined : config} address={adapter.address} />],
            [
              "Route encoding",
              adapter.routeEncoding === "uniswap-v3-path"
                ? "Packed path tokenIn | fee | … | tokenOut"
                : adapter.routeEncoding === "uniswap-v4-poolkey"
                  ? "abi.encode(PoolKey), exactly 160 bytes"
                  : "abi.encodePacked(tokenIn, tokenOut)",
            ],
            ["Recipient", "Must be the calling vault; output goes nowhere else"],
            ...(adapter.kind === "uniswap-v3" && config.uniswapV3
              ? ([["Protocol deployment", <AddressText key="r" config={config} address={config.uniswapV3.swapRouter02} />]] as [string, React.ReactNode][])
              : []),
            ...(adapter.kind === "uniswap-v4" && config.uniswapV4
              ? ([["PoolManager", <AddressText key="p" config={config} address={config.uniswapV4.poolManager} />]] as [string, React.ReactNode][])
              : []),
          ]}
        />
        {adapter.kind === "uniswap-v4" && <V4Pools config={config} />}
        {adapter.demoOnly && <Notice kind="warning">Demo adapter for the Hedera testnet. It is not a market and must never be enabled in a production vault.</Notice>}
        <div className="actions">
          {enabled !== undefined && (
            <button type="button" className="btn btn-secondary" onClick={() => onToggle(adapter.address, !enabled)}>
              {enabled ? "Review disabling adapter" : "Review enabling adapter"}
            </button>
          )}
          <Link className="btn btn-secondary" href={vaultHref("/permissions", scope.vault)}>
            View swap permissions
          </Link>
        </div>
      </div>
    </section>
  );
}

/** Configured v4 pools with their exact PoolKey, hooks address, and route hash (the pool id). */
function V4Pools({ config }: { config: ChainConfig }) {
  const pools = config.uniswapV4?.pools ?? [];
  return (
    <div className="ff-pools">
      <h3>Exact pools a grant can pin</h3>
      {pools.map((p) => {
        const dynamic = isDynamicFee(p.key);
        return (
          <div key={p.label} className="flow-param-group">
            <strong>{p.label}</strong>
            <Kv
              rows={[
                ["Currencies", `${symbolOf(undefined, p.key.currency0, config)} / ${symbolOf(undefined, p.key.currency1, config)}`],
                ["Fee", dynamic ? "Dynamic (set by the hook on every swap)" : `${p.key.fee} (${(p.key.fee / 10_000).toFixed(2)}%)`],
                ["Tick spacing", String(p.key.tickSpacing)],
                ["Hooks", <AddressText key="h" config={config} address={p.key.hooks} />],
                ["Route hash (pool id)", <span key="r" className="mono break">{routeHash(encodeV4PoolKey(p.key))}</span>],
              ]}
            />
            {(dynamic || hasHooks(p.key)) && (
              <Notice kind="warning">
                {dynamic ? "Dynamic-fee hook: its owner can raise the LP and hook fee close to 100%." : "Hooked pool: the hook can change price and fees."} Only the
                vault&apos;s oracle floor protects output, so grant this pool only for tokens with the oracle check enabled.
              </Notice>
            )}
          </div>
        );
      })}
    </div>
  );
}

function V4Reference({ config }: { config: ChainConfig }) {
  return (
    <section className="card flow-adapter-card flow-future-adapter">
      <div className="flow-adapter-logo uniswap-logo">U</div>
      <div className="flow-adapter-content">
        <div className="card-head">
          <div>
            <h2>Uniswap v4 adapter</h2>
            <p className="small muted">Exact PoolKey routes · no deployment configured on {config.name}</p>
          </div>
          <Status label="Not deployed here" />
        </div>
        <p className="muted">
          Set <code>NEXT_PUBLIC_BASE_UNISWAP_V4_ADAPTER_ADDRESS</code> to enable it. The pools it would accept:
        </p>
        <V4Pools config={config} />
      </div>
    </section>
  );
}
