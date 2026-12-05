import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { pageLeadsWithConnect, vaultPillAction } from "@/components/AppShell";
import { IndexedProposalsList } from "@/components/byo/IndexedProposalsList";
import { FenceRulesModal } from "@/components/GameModals";
import { CreateVaultFirst } from "@/components/NoVaultGuard";
import { ZeroGasNotice, ZERO_GAS_RECHECK_MS } from "@/components/ZeroGasNotice";
import { OnboardingActions } from "@/components/OnboardingActions";
import { TestFundsModalView } from "@/components/TestFundsModal";
import { WalletSignInTriggerView } from "@/components/WalletSignInControl";
import { getChainConfig } from "@/config/chains";
import { STRATEGY_ROSTER } from "@/lib/farmhandRoster";
import { deployNeedsGas, onboardingStage, onboardingStep, onboardingSteps, vaultPresence } from "@/lib/onboarding";
import { evaluateTestnetWalletFunds } from "@/lib/walletFunds";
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
  it("uses one has-vault predicate: none only after a full scan finds nothing, and a link or selection counts as a vault", () => {
    const known = { account: OWNER, factoryDeployed: true, scanComplete: true, scanPartial: false, vaultCount: 0 };
    expect(vaultPresence(known)).toBe("none");
    expect(vaultPresence({ ...known, account: undefined })).toBe("unknown");
    expect(vaultPresence({ ...known, scanComplete: false })).toBe("unknown");
    expect(vaultPresence({ ...known, scanPartial: true })).toBe("unknown");
    expect(vaultPresence({ ...known, factoryDeployed: false })).toBe("unknown");
    expect(vaultPresence({ ...known, vaultCount: 1 })).toBe("some");
    expect(vaultPresence({ ...known, linkedVault: true })).toBe("some");
    expect(vaultPresence({ ...known, scanComplete: false, linkedVault: true })).toBe("some");
  });

  it("keeps the guard, Sign in and the Farmhands hire button in agreement while the scan is loading, failed or partial", () => {
    const base = { account: OWNER, factoryDeployed: true, vaultCount: 0 };
    const scans = {
      loading: { scanComplete: false, scanPartial: false },
      failed: { scanComplete: false, scanPartial: false },
      partial: { scanComplete: true, scanPartial: true },
      complete: { scanComplete: true, scanPartial: false },
    } as const;
    for (const [name, scan] of Object.entries(scans)) {
      const presence = vaultPresence({ ...base, ...scan });
      const guardActive = presence === "none";
      const signIn = renderToStaticMarkup(
        createElement(WalletSignInTriggerView, { config: hedera, account: OWNER, state: { status: "signed-out" }, onOpenModal: noop, hasVault: presence !== "none" }),
      );
      expect(signIn === "", `${name}: Sign in hidden only when the guard shows`).toBe(guardActive);
      expect(guardActive, name).toBe(name === "complete");
    }
  });

  it("renders the Create a vault first notice with one gold button", () => {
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
    // With 0 gas the hand-off is secondary; once gas arrives it becomes the gold next step.
    const noGas = renderToStaticMarkup(createElement(TestFundsModalView, { ...props, nativeBalance: 0n, onCreateVault: noop }));
    expect(noGas).toMatch(/game-btn game-btn-wood" data-test-funds-next="create-vault">Next: create your vault/);
    const noVault = renderToStaticMarkup(createElement(TestFundsModalView, { ...props, nativeBalance: 10n ** 18n, onCreateVault: noop }));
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

  it("makes Hire the gold button on Farmhands, and sends a wallet with no vault to create one", () => {
    const trench = STRATEGY_ROSTER.find((entry) => entry.id === "trench-digger")!;
    expect(createToHireLabel(trench)).toBe("Create a vault to hire Trench Digger");
    const render = (list: { vault: Address }[], vault?: Address, knownNoVault = false) =>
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
          knownNoVault,
        }),
      );
    // The page header's own-agent link is secondary; the selected Farmhand's hire button is the gold one.
    const header = (html: string) => html.slice(html.indexOf("Farmhands</h1>"), html.indexOf("fh-choose-heading"));
    const showcase = (html: string) => html.slice(html.indexOf("fh-showcase-card"), html.indexOf("</article>", html.indexOf("fh-showcase-card")));
    // An unknown scan never swaps the hire button for "Create a vault".
    expect(render([])).toContain("Hire Trench Digger");
    const none = render([], undefined, true);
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

describe("design review and live QA fixes", () => {
  it("keeps one gold Connect: the header Connect is secondary where the page already leads with Connect wallet", () => {
    expect(pageLeadsWithConnect("/")).toBe(true);
    expect(pageLeadsWithConnect("/connect")).toBe(true);
    expect(pageLeadsWithConnect("/vault")).toBe(false);
  });

  it("explains the vault rules with the limits first and the price check last", () => {
    const text = strip(renderToStaticMarkup(createElement(FenceRulesModal, { onClose: noop })));
    expect(text).toMatch(/Only you can withdraw.*Limits enforced on-chain.*Stop any agent anytime.*Price check · an extra layer/);
    expect(text).not.toMatch(/Chainlink fair price|energy windows|\bpermit\b|Only your wallet/);
  });

  it("asks a connected wallet with no vault to create one on Requests, not to connect", () => {
    const props = { config: hedera, feed: { kind: "no-vault" } as const, onOpenProposal: noop };
    const connected = strip(renderToStaticMarkup(createElement(IndexedProposalsList, { ...props, connected: true })));
    expect(connected).toContain("Create your vault");
    expect(connected).not.toContain("Connect wallet");
    expect(strip(renderToStaticMarkup(createElement(IndexedProposalsList, props)))).toContain("Connect wallet");
  });

  it("renders the Add an agent choices as full-width tiles", () => {
    const step = onboardingStep("funded-no-agent", { vault: VAULT, canPair: true });
    const open = renderToStaticMarkup(createElement(OnboardingActions, { step, initialChoiceOpen: true }));
    expect(open.match(/class="ff-choice-tile"/g)).toHaveLength(2);
  });
});
