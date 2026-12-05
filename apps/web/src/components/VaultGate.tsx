"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { art } from "@/art/manifest";
import type { VaultState } from "@/lib/chainReads";
import { errorMessage, useFieldName, useVaultOrigin, useVaultState, useWatchedVaults } from "@/lib/hooks";
import { useFarm, useSelectedVault } from "./FarmContext";
import { SpotArt } from "./SpotArt";
import { EmptyState, Notice } from "./ui";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Everything a vault screen needs: the selected vault, its state, its factory origin, and whether owner actions apply. */
export function useVaultScope(options?: { loadState?: boolean }) {
  const farm = useFarm();
  const selected = useSelectedVault();
  const shouldLoadState = (options?.loadState ?? true) || Boolean(farm.account);
  const state = useVaultState(farm.config, shouldLoadState ? selected.vault : undefined);
  const origin = useVaultOrigin(farm.config, selected.vault, selected.fromFactoryScan);
  const [name] = useFieldName(farm.config.id, selected.vault);
  const verified = origin.data?.status === "verified";
  const isOwner = Boolean(state.data && farm.account && same(state.data.owner, farm.account));
  /** Owner transactions are offered only for a factory-verified vault, owned by the connected live wallet. */
  const ownerActions = verified && isOwner && farm.canSign;
  return { ...farm, ...selected, state, origin, name, verified, isOwner, ownerActions };
}

export type VaultScope = ReturnType<typeof useVaultScope>;

/** Why owner actions are not available, or nothing when they are. */
export function OwnerActionNote({ scope }: { scope: VaultScope }) {
  if (scope.ownerActions) return null;
  let text: string;
  if (!scope.account) text = "Connect the owner wallet to sign owner transactions.";
  else if (!scope.canSign) text = `Switch your wallet to ${scope.config.name} to sign.`;
  else if (!scope.verified) text = "Owner actions stay off until the vault's factory origin is verified.";
  else if (scope.state.isLoading || !scope.state.data) text = "Checking vault ownership on-chain…";
  else text = "The connected account is not this vault's owner. Owner actions are disabled.";
  return <Notice kind="warning">{text}</Notice>;
}

/** Renders loading, empty, unverified, and error states; otherwise the screen with the loaded vault state. */
export function VaultGate({ scope, children }: { scope: VaultScope; children: (state: VaultState) => ReactNode }) {
  const watched = useWatchedVaults(scope.config.id, scope.account);
  if (!scope.vault) {
    if (scope.account && scope.discovery.isLoading) return <Skeleton label="Finding your vaults" />;
    if (scope.account && scope.discovery.error) {
      return <ReadError title="Could not find your vaults" retrying={scope.discovery.isFetching} onRetry={() => void scope.discovery.refetch()}>
        {errorMessage(scope.discovery.error)}
      </ReadError>;
    }
    const partial = scope.discovery.data?.partial === true;
    return (
      <EmptyState
        eyebrow="Your vault"
        title={partial ? "No vaults found in the scanned blocks" : scope.account ? "Create your first vault" : "Connect to see your vaults"}
        description={
          partial ? "Vault discovery covered recent blocks. Older vaults may be missing."
            : scope.account
            ? "Create a vault through the factory, or add a vault the factory created for you."
            : "Connect the owner wallet. Your vaults come from the factory's VaultCreated events."
        }
        actions={
          <Link className="btn btn-primary" href={scope.account ? "/deploy" : "/connect"}>
            {partial ? "Create a vault" : scope.account ? "Create your first vault" : "Connect wallet"}
          </Link>
        }
      />
    );
  }
  if (scope.origin.isLoading) return <Skeleton label="Checking the vault's factory origin" />;
  if (scope.origin.error) {
    return <ReadError title="Could not check the vault’s factory origin" retrying={scope.origin.isFetching} onRetry={() => void scope.origin.refetch()}>
      {errorMessage(scope.origin.error)}. Owner actions stay off.
    </ReadError>;
  }
  if (scope.origin.data?.status === "unverified") {
    const { partial, reason } = scope.origin.data;
    const remembered = watched.vaults.some((v) => same(v, scope.vault!));
    return (
      <section className="card ff-unverified">
        <h2>{partial ? "Could not verify the vault’s factory origin" : "Not a Frog Farm vault from the configured factory."}</h2>
        <Notice kind={partial ? "warning" : "danger"}>
          <p>
            <span className="mono break">{scope.vault}</span>
          </p>
          <p>{reason}</p>
          <p>Owner actions require a VaultCreated event from the configured factory.</p>
        </Notice>
        <div className="actions">
          {remembered && (
            <button type="button" className="btn btn-danger" onClick={() => watched.remove(scope.vault!)}>
              Forget this address
            </button>
          )}
          <Link className="btn btn-secondary" href="/">
            Back to your vaults
          </Link>
        </div>
      </section>
    );
  }
  if (scope.state.isLoading) return <Skeleton label="Loading the vault" />;
  if (scope.state.error || !scope.state.data) {
    return <ReadError title="Could not read the vault" retrying={scope.state.isFetching} onRetry={() => void scope.state.refetch()}>
      {errorMessage(scope.state.error)}
    </ReadError>;
  }
  return <>{children(scope.state.data)}</>;
}

export function FieldLoading({ label }: { label: string }) {
  return (
    <div className="farm-loading" role="status">
      <SpotArt asset={art.seedSatchel} />
      <div>
        <p className="muted small">{label}…</p>
        <div className="farm-loading-row" aria-hidden="true" />
      </div>
    </div>
  );
}

export function Skeleton({ label }: { label: string }) {
  return <section className="vault-ledger ledger-loading"><FieldLoading label={label} /></section>;
}

export function ReadError({ title, children, retrying = false, onRetry }: {
  title: string; children: ReactNode; retrying?: boolean; onRetry: () => void;
}) {
  if (retrying) return <FieldLoading label="Retrying the network read" />;
  return (
    <div className="farm-read-error" role="alert">
      <SpotArt asset={art.fieldRest} />
      <div>
        <strong>{title}</strong>
        <p>{children}</p>
        <button className="btn btn-secondary btn-small" type="button" onClick={onRetry}>Retry</button>
      </div>
    </div>
  );
}
