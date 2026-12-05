"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useFarm, useFarmVaults } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { EmptyState } from "@/components/ui";
import { onboardCopy } from "@/lib/onboarding";

/**
 * True only when we know a connected wallet has no vault on a deployed network: the factory scan finished, covered
 * every block, and found none. While scanning, or with no wallet, the page shows as usual.
 */
export function shouldGuardNoVault(input: {
  account?: string;
  factoryDeployed: boolean;
  scanComplete: boolean;
  scanPartial: boolean;
  vaultCount: number;
}): boolean {
  return Boolean(input.account) && input.factoryDeployed && input.scanComplete && !input.scanPartial && input.vaultCount === 0;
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

/** Live wrapper: shows `CreateVaultFirst` instead of `children` when the connected wallet has no vault. */
export function NoVaultGuard({ children, mode = "replace" }: { children: ReactNode; mode?: "replace" | "notice" }) {
  const { config, account } = useFarm();
  const { list, owned, checkingRemembered } = useFarmVaults();
  const guard = shouldGuardNoVault({
    account,
    factoryDeployed: Boolean(config.factory),
    scanComplete: owned.isSuccess && !checkingRemembered,
    scanPartial: owned.data?.partial === true,
    vaultCount: list.length,
  });
  if (!guard) return <>{children}</>;
  if (mode === "notice") {
    return (
      <>
        <CreateVaultFirst />
        {children}
      </>
    );
  }
  return <CreateVaultFirst />;
}
