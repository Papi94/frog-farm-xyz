"use client";

import Image from "next/image";
import type { Address } from "viem";
import { art } from "@/art/manifest";
import type { ChainConfig } from "@/config/chains";
import type { GrantView } from "@/lib/chainReads";
import { shortAddress } from "@/lib/format";
import { errorMessage, useOwnedVaults, useVaultState, useWatchedVaults } from "@/lib/hooks";
import { Callout, Section } from "./ui";

export function FarmMap({
  config,
  owner,
  selected,
  onSelect,
}: {
  config: ChainConfig;
  owner: Address;
  selected?: Address;
  onSelect: (vault: Address) => void;
}) {
  const owned = useOwnedVaults(config, owner);
  const watched = useWatchedVaults(config.id, owner);

  const vaults = new Map<string, { vault: Address; source: "factory" | "local" }>();
  for (const v of owned.data?.items ?? []) vaults.set(v.vault.toLowerCase(), { vault: v.vault, source: "factory" });
  for (const v of watched.vaults) {
    if (!vaults.has(v.toLowerCase())) vaults.set(v.toLowerCase(), { vault: v, source: "local" });
  }

  return (
    <Section
      title="Farm map"
      actions={
        <button type="button" className="secondary" onClick={() => owned.refetch()} disabled={owned.isFetching}>
          {owned.isFetching ? "Scanning…" : "Rescan"}
        </button>
      }
    >
      {owned.data && (
        <p className="muted small">
          VaultCreated events for your address, blocks {owned.data.fromBlock.toString()}–{owned.data.toBlock.toString()}{" "}
          on {config.name}. Older vaults can be added by address.
        </p>
      )}
      {owned.error && <Callout tone="warn">Vault scan failed: {errorMessage(owned.error)}</Callout>}
      {vaults.size === 0 && !owned.isFetching && <p className="muted">No fields yet. Create a vault below.</p>}
      <div className="farm-grid">
        {[...vaults.values()].map(({ vault, source }) => (
          <FieldTile
            key={vault}
            config={config}
            vault={vault}
            source={source}
            selected={selected?.toLowerCase() === vault.toLowerCase()}
            onSelect={() => onSelect(vault)}
            onForget={source === "local" ? () => watched.remove(vault) : undefined}
          />
        ))}
      </div>
    </Section>
  );
}

type FarmhandStatus = "active" | "idle";

/** One Farmhand per operator. It is active while any of its grants is unrevoked and unexpired. */
export function farmhandsOf(grants: readonly GrantView[], nowSeconds: bigint) {
  const byOperator = new Map<string, { operator: Address; grants: GrantView[]; status: FarmhandStatus }>();
  for (const g of grants) {
    const key = g.operator.toLowerCase();
    const entry = byOperator.get(key) ?? { operator: g.operator, grants: [], status: "idle" as FarmhandStatus };
    entry.grants.push(g);
    if (!g.revoked && g.expiry >= nowSeconds) entry.status = "active";
    byOperator.set(key, entry);
  }
  return [...byOperator.values()];
}

function FieldTile({
  config,
  vault,
  source,
  selected,
  onSelect,
  onForget,
}: {
  config: ChainConfig;
  vault: Address;
  source: "factory" | "local";
  selected: boolean;
  onSelect: () => void;
  onForget?: () => void;
}) {
  const state = useVaultState(config, vault);
  const farmhands = state.data ? farmhandsOf(state.data.grants, state.data.nowSeconds) : [];

  return (
    <div className={`field-tile ${selected ? "selected" : ""}`}>
      <button type="button" className="field-button" onClick={onSelect} aria-pressed={selected}>
        <Image
          className="field-art"
          src={art.field.src}
          width={art.field.width}
          height={art.field.height}
          alt={art.field.alt}
          unoptimized
        />
        <span className="field-label mono">{shortAddress(vault)}</span>
        <span className="farmhands">
          {farmhands.map((f) => (
            <span
              key={f.operator}
              className={`farmhand ${f.status}`}
              title={`Operator ${f.operator}: ${f.grants.length} grant(s), ${f.status}`}
            >
              <Image
                src={art.farmhand.src}
                width={art.farmhand.width}
                height={art.farmhand.height}
                alt={`${art.farmhand.alt} ${f.operator}`}
                unoptimized
              />
              <span className="mono small">{shortAddress(f.operator)}</span>
            </span>
          ))}
        </span>
      </button>
      <div className="field-meta small">
        {state.isLoading && <span className="muted">Loading…</span>}
        {state.error && <span className="error">Unreadable vault: {errorMessage(state.error)}</span>}
        {state.data && (
          <span className="muted">
            {state.data.grants.length} grant(s){state.data.omittedGrants > 0n ? ` (+${state.data.omittedGrants} older)` : ""}
            {source === "local" ? " · added locally" : ""}
          </span>
        )}
        {onForget && (
          <button type="button" className="link" onClick={onForget}>
            Forget
          </button>
        )}
      </div>
    </div>
  );
}
