import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { vaultPillAction } from "@/components/AppShell";
import { CreateVaultFirst, shouldGuardNoVault } from "@/components/NoVaultGuard";
import { OnboardingActions } from "@/components/OnboardingActions";
import { TestFundsModalView } from "@/components/TestFundsModal";
import { WalletSignInTriggerView } from "@/components/WalletSignInControl";
import { getChainConfig } from "@/config/chains";
import { STRATEGY_ROSTER } from "@/lib/farmhandRoster";
import { onboardingStage, onboardingStep, onboardingSteps } from "@/lib/onboarding";
import { evaluateTestnetWalletFunds } from "@/lib/walletFunds";
import { deployNeedsGas } from "@/screens/DeployScreen";
import { createToHireLabel, FarmhandsBody } from "@/screens/FarmhandsScreen";

const hedera = getChainConfig(296)!;
const OWNER = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9" as Address;
const VAULT = "0xc9Ba16C1BE988E2D541948dcc09f68B096872E25" as Address;
const noop = () => {};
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

  it("leaves out bring-your-own where pairing is not deployed", () => {
    expect(onboardingStep("no-vault", { canPair: false }).secondary.map((s) => s.id)).toEqual(["farmhands"]);
    // With no pairing, "Add an agent" has only one way, so the gold button goes straight to hiring a Farmhand.
    const hireOnly = onboardingStep("funded-no-agent", { vault: VAULT, canPair: false });
    expect(hireOnly.primary).toMatchObject({ label: "Hire a Farmhand", kind: "href", href: `/permissions?vault=${VAULT}` });
    expect(hireOnly.secondary).toEqual([]);
  });

  it("opens one choice for a funded vault with no agent: hire a Farmhand or set up your own", () => {
    const step = onboardingStep("funded-no-agent", { vault: VAULT, canPair: true });
    expect(step.secondary).toEqual([]);
    expect(step.primary.kind).toBe("choose");
    if (step.primary.kind !== "choose") return;
    expect(step.primary.choices.map(({ label, href }) => [label, href])).toEqual([
      ["Hire a Farmhand", `/permissions?vault=${VAULT}`],
      ["Bring your own agent", `/agents/templates?vault=${VAULT}`],
    ]);
    const home = renderToStaticMarkup(createElement(OnboardingActions, { step, className: "meadow-inspector-actions" }));
    expect(home.match(/game-btn-gold/g)).toHaveLength(1);
    expect(home).toMatch(/<button type="button" class="game-btn game-btn-gold" data-onboarding-action="add-agent" aria-haspopup="dialog">.*Add an agent<\/button>/);
    expect(home).not.toContain("Bring your own agent");
    const open = renderToStaticMarkup(createElement(OnboardingActions, { step, initialChoiceOpen: true }));
    expect(strip(open)).toContain("Pick how your vault gets an agent. Either way, you sign its limits.");
    expect(open).toContain(`data-onboarding-choice-option="hire" href="/permissions?vault=${VAULT}"`);
    expect(open).toContain(`data-onboarding-choice-option="own" href="/agents/templates?vault=${VAULT}"`);
    expect(open).toContain('role="dialog"');
  });

  it("starts the three hero cards with the vault", () => {
    expect(onboardingSteps().map((s) => s.title)).toEqual(["Create your vault", "Add an agent", "Sign its limits"]);
    expect(onboardingSteps().map((s) => s.text).join(" ")).not.toMatch(/[()—–]/);
  });
});

describe("onboarding: guards and hand-offs", () => {
  it("guards the agent pages only when a connected wallet is known to have no vault", () => {
    const known = { account: OWNER, factoryDeployed: true, scanComplete: true, scanPartial: false, vaultCount: 0 };
    expect(shouldGuardNoVault(known)).toBe(true);
    expect(shouldGuardNoVault({ ...known, account: undefined })).toBe(false);
    expect(shouldGuardNoVault({ ...known, scanComplete: false })).toBe(false);
    expect(shouldGuardNoVault({ ...known, scanPartial: true })).toBe(false);
    expect(shouldGuardNoVault({ ...known, factoryDeployed: false })).toBe(false);
    expect(shouldGuardNoVault({ ...known, vaultCount: 1 })).toBe(false);

    const html = renderToStaticMarkup(createElement(CreateVaultFirst));
    expect(strip(html)).toContain("Create a vault first");
    expect(strip(html)).toContain("An agent trades from your vault, so you need one before pairing.");
    expect(html).toMatch(/<a class="game-btn game-btn-gold" href="\/deploy">.*Create your vault<\/a>/);
  });

  it("points the header vault pill at the create dialog or the vault list once the vaults are known", () => {
    expect(vaultPillAction({ factoryDeployed: true, vaultsKnown: true, vaultCount: 0 })).toBe("rules");
    expect(vaultPillAction({ account: OWNER, factoryDeployed: true, vaultsKnown: false, vaultCount: 0 })).toBe("rules");
    expect(vaultPillAction({ account: OWNER, factoryDeployed: false, vaultsKnown: true, vaultCount: 0 })).toBe("rules");
    expect(vaultPillAction({ account: OWNER, factoryDeployed: true, vaultsKnown: true, vaultCount: 0 })).toBe("create");
    expect(vaultPillAction({ account: OWNER, factoryDeployed: true, vaultsKnown: true, vaultCount: 3 })).toBe("list");
  });

  it("hands the test-funds dialog off to creating a vault when the wallet has none", () => {
    const evaluation = evaluateTestnetWalletFunds({ config: hedera, nativeBalance: 0n, tokenBalances: {} });
    const props = { config: hedera, account: OWNER, evaluation, onClose: noop, faucetSlot: createElement("div") };
    const withVault = renderToStaticMarkup(createElement(TestFundsModalView, props));
    expect(withVault).not.toContain("Next: create your vault");
    const noVault = renderToStaticMarkup(createElement(TestFundsModalView, { ...props, onCreateVault: noop }));
    expect(noVault).toMatch(/game-btn game-btn-gold" data-test-funds-next="create-vault">Next: create your vault/);
    expect(noVault).toContain("Not now");
  });

  it("hides Sign in until the wallet has a vault, but always shows a signed-in session", () => {
    const base = { config: hedera, account: OWNER, onOpenModal: noop };
    expect(renderToStaticMarkup(createElement(WalletSignInTriggerView, { ...base, state: { status: "signed-out" }, hasVault: false }))).toBe("");
    expect(renderToStaticMarkup(createElement(WalletSignInTriggerView, { ...base, state: { status: "signed-out" }, hasVault: true }))).toContain("Sign in");
    expect(
      renderToStaticMarkup(
        createElement(WalletSignInTriggerView, {
          ...base,
          state: { status: "signed-in", address: OWNER, expiresAt: "2027-01-01T00:00:00Z", csrfToken: "x" },
          hasVault: false,
        }),
      ),
    ).toContain("Signed in");
  });

  it("warns before creating a vault with zero gas, and only then", () => {
    expect(deployNeedsGas({ account: OWNER, factoryDeployed: true, nativeBalance: 0n })).toBe(true);
    expect(deployNeedsGas({ account: OWNER, factoryDeployed: true, nativeBalance: 1n })).toBe(false);
    expect(deployNeedsGas({ account: OWNER, factoryDeployed: true, nativeBalance: undefined })).toBe(false);
    expect(deployNeedsGas({ factoryDeployed: true, nativeBalance: 0n })).toBe(false);
  });

  it("makes Hire the gold button on Farmhands, and sends a wallet with no vault to create one", () => {
    const trench = STRATEGY_ROSTER.find((entry) => entry.id === "trench-digger")!;
    expect(createToHireLabel(trench)).toBe("Create a vault to hire Trench Digger");
    const render = (list: { vault: Address }[], vault?: Address) =>
      renderToStaticMarkup(
        createElement(FarmhandsBody, {
          config: hedera,
          list,
          vault,
          vaultName: "Main vault",
          panel: { kind: "no-vault" },
          selected: trench,
          onSelect: noop,
          onVaultChange: noop,
          stateFetching: false,
          activityFetching: false,
          onRetryState: noop,
          onRetryActivity: noop,
        }),
      );
    // The page header's own-agent link is secondary; the selected Farmhand's hire button is the gold one.
    const header = (html: string) => html.slice(html.indexOf("Farmhands</h1>"), html.indexOf("fh-choose-heading"));
    const showcase = (html: string) => html.slice(html.indexOf("fh-showcase-card"), html.indexOf("</article>", html.indexOf("fh-showcase-card")));
    const none = render([]);
    expect(header(none)).not.toContain("game-btn-gold");
    expect(showcase(none)).toMatch(/<a class="game-btn game-btn-gold" data-hire-needs-vault="true" href="\/deploy\/?">.*Create a vault to hire Trench Digger<\/a>/);
    expect(showcase(none).match(/game-btn-gold/g)).toHaveLength(1);
    expect(strip(none)).not.toContain("Go to your vaults");
    const withVault = render([{ vault: VAULT }], VAULT);
    expect(showcase(withVault)).toMatch(/game-btn game-btn-gold" href="\/permissions\?vault=[^"]+&amp;farmhand=trench-digger">.*Hire Trench Digger<\/a>/);
    expect(showcase(withVault).match(/game-btn-gold/g)).toHaveLength(1);
  });
});

describe("protections framing: limits first, the price check as an extra layer", () => {
  it("leads with the limits and names Chainlink only as the data source", async () => {
    const { readFileSync } = await import("node:fs");
    const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
    const modals = read("components/GameModals.tsx");
    expect(modals).toContain("Price check · an extra layer");
    expect(modals).not.toContain("Chainlink fair price");
    expect(read("components/HireWorkspace.tsx")).not.toContain("clears your vault&apos;s Chainlink price check");
    const safety = read("../content/docs/safety-and-price-check.md");
    expect(safety).toContain("Your limits are the protection that always applies. The price check is a second layer against bad fills.");
    expect(safety).not.toMatch(/^summary: The Chainlink price check/m);
    expect(read("../content/docs/faq.md")).toContain("It reduces bad fills. It does not remove risk.");
  });
});
