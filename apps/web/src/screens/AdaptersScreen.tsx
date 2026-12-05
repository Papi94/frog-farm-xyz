"use client";

import Link from "next/link";
import type { Address } from "viem";
import { art } from "@/art/manifest";
import { EnabledAdapters } from "@/components/EnabledAdapters";
import { vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { useAdapterToggle } from "@/components/ownerActions";
import { SpotArt } from "@/components/SpotArt";
import { AddressText, FieldPlaque, Kv, Notice, OwnerNote, PageHeading, Status } from "@/components/ui";
import { OwnerActionNote, ReadError, Skeleton, useVaultScope, type VaultScope } from "@/components/VaultGate";
import type { AdapterInfo, ChainConfig } from "@/config/chains";
import { knownAdapters } from "@/lib/adapters";
import { errorMessage } from "@/lib/errors";
import { encodeV4PoolKey, hasHooks, isDynamicFee, routeHash } from "@/lib/route";
import { symbolOf } from "@/lib/tokens";

export function AdaptersScreen() {
  const scope = useVaultScope();
  const { config, vault } = scope;
  const toggle = useAdapterToggle(scope);
  const adapters = knownAdapters(config);
  const state = scope.verified && !scope.state.error ? scope.state.data : undefined;
  const enabledOf = (a: Address) => state?.adapters.find((x) => x.address.toLowerCase() === a.toLowerCase())?.enabled;

  return (
    <>
      <PageHeading
        eyebrow="Settings"
        title="Swap adapters"
        description="Typed DEX swap adapters for your vault. Only the owner can turn an adapter on or off, and every permission pins its exact route."
      />
      {vault && <FieldPlaque name={scope.name} config={config} />}
      {vault && <OwnerActionNote scope={scope} />}
      {vault && (scope.origin.isLoading || scope.state.isLoading) && <Skeleton label="Checking adapters for this vault" />}
      {vault && scope.origin.error && <ReadError title="Could not verify vault origin" retrying={scope.origin.isFetching} onRetry={() => void scope.origin.refetch()}>{errorMessage(scope.origin.error)}</ReadError>}
      {vault && scope.verified && scope.state.error && <ReadError title="Could not read enabled adapters" retrying={scope.state.isFetching} onRetry={() => void scope.state.refetch()}>{errorMessage(scope.state.error)}</ReadError>}
      {vault && scope.origin.data?.status === "unverified" && <Notice kind="danger">{scope.origin.data.reason} Adapter changes are not offered.</Notice>}
      {config.routeUnavailable && (
        <aside className="price-guard-caveat" aria-label="Price check heads-up">
          <SpotArt asset={art.priceGuardScale} className="price-guard-caveat-art" />
          <div>
            <strong>Price check heads-up on {config.name}</strong>
            <p>This test pool&apos;s price is far from the Chainlink price. The price check blocks buys on-chain.</p>
            <small className="muted">{config.routeUnavailable}</small>
          </div>
        </aside>
      )}
      <div className="flow-adapter-stack">
        {vault && scope.verified && <EnabledAdapters scope={scope} onDisable={(adapter) => toggle.open(adapter, false)} />}
        {adapters.length === 0 && <Notice kind="warning">No adapter deployment is configured for {config.name}. Set the adapter address variables in .env.example.</Notice>}
        {adapters.map((a) => (
          <AdapterCard key={a.address} adapter={a} config={config} enabled={enabledOf(a.address)} scope={scope} onToggle={toggle.open} />
        ))}
        {config.uniswapV4 && !adapters.some((a) => a.kind === "uniswap-v4") && <V4Reference config={config} />}
        <section className="vault-ledger ledger-form">
          <header className="vault-ledger-rail">
            <h2><Icon name="tools" /> KyberSwap</h2>
            <Status label="Pending review" kind="warning" />
          </header>
          <div className="ledger-form-body">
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
          </div>
        </section>
      </div>
      {toggle.dialog}
      <section className="vault-ledger ledger-form">
        <header className="vault-ledger-rail"><h2><Icon name="lock" /> Adapter permissions</h2></header>
        <div className="ledger-form-body">
          <p><code>setAdapter</code> is owner-only. Enabling an adapter grants nothing by itself; disabling it stops every grant that uses it at once.</p>
          <p>The vault forwards only routes whose keccak256 hash the owner granted. A v4 route hash is the pool id, so it pins fee and hooks.</p>
        </div>
      </section>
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
  return (
    <section className="vault-ledger ledger-form">
      <header className="vault-ledger-rail">
        <h2><Icon name="tools" /> {adapter.label}</h2>
        <div className="flow-tags">
          <Status label={adapter.demoOnly ? "Testnet only" : "Configured deployment"} kind={adapter.demoOnly ? "warning" : "success"} />
          {enabled !== undefined && <Status label={enabled ? "Enabled for this vault" : "Disabled for this vault"} kind={enabled ? "info" : "neutral"} />}
        </div>
      </header>
      <div className="ledger-form-body">
        <p className="small muted">
          {adapter.kind === "uniswap-v3" && "Typed swaps via SwapRouter02 exactInput"}
          {adapter.kind === "uniswap-v4" && "PoolManager unlock and swap, without Universal Router or Permit2"}
          {adapter.kind === "oracle-swap" && "Swaps test tokens from the adapter’s inventory at the Chainlink price"}
        </p>
        <Kv
          rows={[
            ["Chain", `${config.name} · ${config.id}`],
            ["Adapter deployment", <AddressText key="a" config={config} address={adapter.address} />],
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
        {adapter.demoOnly && <Notice kind="warning">Hedera testnet only. The adapter uses its own test-token inventory and must never be enabled in a production vault.</Notice>}
        <div className="actions">
          {enabled !== undefined && (
            <button type="button" className="btn btn-secondary" onClick={() => onToggle(adapter.address, !enabled)}>
              <Icon name="lock" />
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
                ["Fee", dynamic ? "Dynamic, set by the hook on every swap" : `${p.key.fee} · ${(p.key.fee / 10_000).toFixed(2)}%`],
                ["Tick spacing", String(p.key.tickSpacing)],
                ["Hooks", <AddressText key="h" config={config} address={p.key.hooks} />],
                ["Route hash · pool id", <span key="r" className="mono break">{routeHash(encodeV4PoolKey(p.key))}</span>],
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
    <section className="vault-ledger ledger-form">
      <header className="vault-ledger-rail">
        <h2><Icon name="tools" /> Uniswap v4 adapter</h2>
        <Status label="Not deployed here" />
      </header>
      <div className="ledger-form-body">
        <p className="muted">
          Set <code>NEXT_PUBLIC_BASE_UNISWAP_V4_ADAPTER_ADDRESS</code> to enable it. The pools it would accept:
        </p>
        <V4Pools config={config} />
      </div>
    </section>
  );
}
