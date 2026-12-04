import { describe, expect, it } from "vitest";
import { getAddress, type Address } from "viem";
import { farmhandHireHref, resolveSelectedVault, type VaultListItem } from "./selectedVault";

const VAULT_1 = getAddress("0x4ce1000000000000000000000000000000009ed8");
const VAULT_2 = getAddress("0xea9b00000000000000000000000000000000fa57");
const OTHER = "0x1111111111111111111111111111111111111111" as Address;

const LIST: readonly VaultListItem[] = [
  { vault: VAULT_1, source: "factory" },
  { vault: VAULT_2, source: "factory" },
];

describe("selectedVault persistence and Farmhands hire links", () => {
  it("prefers the explicit ?vault= query parameter over remembered and first vaults", () => {
    const res = resolveSelectedVault({
      urlVault: VAULT_2.toLowerCase(),
      rememberedVault: VAULT_1,
      list: LIST,
    });
    expect(res).toEqual({ vault: VAULT_2, fromFactoryScan: true, explicit: true });
  });

  it("carries the remembered selected vault instead of falling back to the first vault", () => {
    const res = resolveSelectedVault({
      urlVault: null,
      rememberedVault: VAULT_2,
      list: LIST,
    });
    expect(res).toEqual({ vault: VAULT_2, fromFactoryScan: true, explicit: false });
  });

  it("falls back to the first owned vault when the remembered vault is not in the current list", () => {
    const res = resolveSelectedVault({
      urlVault: null,
      rememberedVault: OTHER,
      list: LIST,
    });
    expect(res).toEqual({ vault: VAULT_1, fromFactoryScan: true, explicit: false });
  });

  it("builds Farmhands Hire links targeting the selected vault, not the first vault", () => {
    expect(farmhandHireHref({ id: "weathervane" }, VAULT_2)).toBe(
      `/permissions?vault=${VAULT_2}&farmhand=weathervane`,
    );
    expect(farmhandHireHref({ id: "trench-digger" }, VAULT_2)).toBe(
      `/permissions?vault=${VAULT_2}&farmhand=trench-digger`,
    );
    expect(farmhandHireHref({ id: "custom", isOutsideAgent: true }, VAULT_2)).toBe(
      `/permissions?vault=${VAULT_2}&operator=custom`,
    );
    expect(farmhandHireHref({ id: "weathervane" }, undefined)).toBe(
      "/permissions?farmhand=weathervane",
    );
  });
});
