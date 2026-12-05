"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import type { Address } from "viem";
import { useFarm, useFarmVaults, useSelectedVault } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { EmptyState } from "@/components/ui";
import { onboardCopy, vaultPresence, type VaultPresence } from "@/lib/onboarding";

/** Live has-vault state for the connected wallet. Pass the page's linked or selected vault when it has one. */
export function useVaultPresence(linkedVault?: Address): VaultPresence {
  const { config, account, selectedVault } = useFarm();
  const { list, owned, checkingRemembered } = useFarmVaults();
  return vaultPresence({
    account,
    factoryDeployed: Boolean(config.factory),
    scanComplete: owned.isSuccess && !checkingRemembered,
    scanPartial: owned.data?.partial === true,
    vaultCount: list.length,
    linkedVault: Boolean(linkedVault ?? selectedVault),
  });
}

/** The notice an agent page shows when the wallet has no vault yet: an agent trades from a vault, so create one first. */
export function CreateVaultFirst() {
  return (
    <div data-no-vault-guard>
      <EmptyState
        eyebrow="Your vault"
        title={onboardCopy("vault-first-title")}
        description={onboardCopy("vault-first-body")}
        actions={
          <Link className="game-btn game-btn-gold" href="/deploy">
            <Icon name="plus" /> {onboardCopy("create-vault")}
          </Link>
        }
      />
    </div>
  );
}

/** Live wrapper: shows `CreateVaultFirst` instead of `children` when the connected wallet is known to have no vault. */
export function NoVaultGuard({
  children,
  linked = false,
  before,
}: {
  children: ReactNode;
  linked?: boolean;
  /** Shown above the notice while guarding, such as the page's sub-navigation. */
  before?: ReactNode;
}) {
  const { vault } = useSelectedVault();
  const presence = useVaultPresence(vault);
  // A pairing link names its vault, so it is never replaced by "Create a vault first".
  if (linked || presence !== "none") return <>{children}</>;
  if (!before) return <CreateVaultFirst />;
  return (
    <div className="ff-agents-page">
      {before}
      <CreateVaultFirst />
    </div>
  );
}
