import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { ZeroGasNotice, ZERO_GAS_RECHECK_MS } from "@/components/ZeroGasNotice";
import { getChainConfig } from "@/config/chains";
import { deployNeedsGas, onboardingStage, onboardingStep } from "@/lib/onboarding";

const hedera = getChainConfig(296)!;
const OWNER = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9" as Address;
const VAULT = "0xc9Ba16C1BE988E2D541948dcc09f68B096872E25" as Address;
const strip = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("onboarding: one next step per state", () => {
  it("derives the stage from wallet, vault, funds and live agents", () => {
    expect(onboardingStage({ vaultCount: 0 })).toBe("no-wallet");
    expect(onboardingStage({ account: OWNER, vaultCount: 0 })).toBe("no-vault");
    expect(onboardingStage({ account: OWNER, vaultCount: 1, hasFunds: false })).toBe("empty-vault");
    expect(onboardingStage({ account: OWNER, vaultCount: 1, hasFunds: true, liveAgentCount: 0 })).toBe("funded-no-agent");
    expect(onboardingStage({ account: OWNER, vaultCount: 2, hasFunds: true, liveAgentCount: 1 })).toBe("agent-running");
  });

  it("maps every stage to one primary action and the right secondary actions", () => {
    const table = (["no-wallet", "no-vault", "empty-vault", "funded-no-agent", "agent-running"] as const).map((stage) => {
      const step = onboardingStep(stage, { vault: VAULT, canPair: true });
      return [stage, step.primary.label, step.primary.kind, step.primary.kind === "href" ? step.primary.href : "", step.secondary.map((s) => s.label)];
    });
    expect(table).toEqual([
      ["no-wallet", "Connect wallet", "connect", "", ["Bring your own agent", "Hire a Farmhand"]],
      ["no-vault", "Create your vault", "create", "", ["Bring your own agent", "Hire a Farmhand"]],
      ["empty-vault", "Deposit", "href", `/vault?vault=${VAULT}#deposit-funds`, []],
      ["funded-no-agent", "Add an agent", "choose", "", []],
      ["agent-running", "View your vault", "href", `/vault?vault=${VAULT}`, []],
    ]);
  });
});

describe("onboarding: guards and hand-offs", () => {

  it("blocks every create path with zero gas, and re-enables once gas arrives", () => {
    expect(deployNeedsGas({ account: OWNER, factoryDeployed: true, nativeBalance: 0n })).toBe(true);
    // The balance is polled while it is zero, so the button re-enables shortly after test gas lands.
    expect(ZERO_GAS_RECHECK_MS).toBeLessThanOrEqual(15_000);
    expect(deployNeedsGas({ account: OWNER, factoryDeployed: true, nativeBalance: 10n ** 18n })).toBe(false);
    const notice = renderToStaticMarkup(createElement(ZeroGasNotice, { config: hedera }));
    expect(strip(notice)).toContain("You need HBAR for the network fee before you can create a vault.");
    expect(notice).toMatch(/href="\/faucet\/?"/);
    // Both create surfaces read the same hook and refuse to start the wallet call while it is true.
    const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
    for (const file of ["components/GameModals.tsx", "screens/DeployScreen.tsx"]) {
      const src = read(file);
      expect(src, file).toContain("useCreateVaultNeedsGas(config, account)");
      expect(src, file).toMatch(/if \(!config\.factory \|\| !account \|\| !canSign \|\| zeroGas/);
    }
    expect(read("components/GameModals.tsx")).toContain("disabled={tx.busy || zeroGas}");
    expect(deployNeedsGas({ account: OWNER, factoryDeployed: true, nativeBalance: 1n })).toBe(false);
    expect(deployNeedsGas({ account: OWNER, factoryDeployed: true, nativeBalance: undefined })).toBe(false);
    expect(deployNeedsGas({ factoryDeployed: true, nativeBalance: 0n })).toBe(false);
  });
});
