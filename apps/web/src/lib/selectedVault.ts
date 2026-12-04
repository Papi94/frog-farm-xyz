import { getAddress, isAddress, type Address } from "viem";

export interface VaultListItem {
  vault: Address;
  source: "factory" | "local";
}

export function selectedVaultKey(chainId: number): string {
  return `frogfarm:selected-vault:${chainId}`;
}

export interface SelectedVaultResolution {
  vault?: Address;
  fromFactoryScan: boolean;
  explicit: boolean;
}

/**
 * Resolves the active vault for a screen in priority order:
 * 1. Explicit `?vault=` query param when valid.
 * 2. Remembered selected vault for this chain when it belongs to the owner's discovered vaults.
 * 3. First discovered vault on this chain.
 */
export function resolveSelectedVault(input: {
  urlVault?: string | null;
  rememberedVault?: string | null;
  list: readonly VaultListItem[];
}): SelectedVaultResolution {
  const rawUrl = input.urlVault?.trim();
  if (rawUrl && isAddress(rawUrl, { strict: false })) {
    const vault = getAddress(rawUrl);
    const match = input.list.find((entry) => entry.vault.toLowerCase() === vault.toLowerCase());
    return { vault, fromFactoryScan: match?.source === "factory", explicit: true };
  }

  const rawRemembered = input.rememberedVault?.trim();
  if (rawRemembered && isAddress(rawRemembered, { strict: false })) {
    const remembered = getAddress(rawRemembered);
    const match = input.list.find((entry) => entry.vault.toLowerCase() === remembered.toLowerCase());
    if (match) {
      return { vault: match.vault, fromFactoryScan: match.source === "factory", explicit: false };
    }
  }

  const first = input.list[0];
  return { vault: first?.vault, fromFactoryScan: first?.source === "factory", explicit: false };
}

/** Builds the Farmhands screen hire link while preserving the currently selected vault. */
export function farmhandHireHref(
  profile: { id: string; isOutsideAgent?: boolean },
  vault: Address | undefined,
): string {
  const base = vault ? `/permissions?vault=${vault}` : "/permissions";
  const join = vault ? "&" : "?";
  return profile.isOutsideAgent ? `${base}${join}operator=custom` : `${base}${join}farmhand=${profile.id}`;
}
