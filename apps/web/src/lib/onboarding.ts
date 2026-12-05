import type { Address } from "viem";
import { renderPlanCatalogLine } from "@/lib/reports/catalog";

/**
 * First-run state to next step. One gold button per screen: the primary action follows the state, and any secondary
 * actions are plain buttons or links. Every label comes from the catalog (`plan-onboard-*`), so a copy pass can swap
 * the words in backend/internal/catalog/copy.go without touching the screens.
 */
export type OnboardingStage =
  | "no-wallet"
  | "no-vault"
  | "empty-vault"
  | "funded-no-agent"
  | "agent-running";

export interface OnboardingChoice {
  id: string;
  label: string;
  detail: string;
  href: string;
}

export type OnboardingAction =
  | { id: string; label: string; kind: "connect" }
  | { id: string; label: string; kind: "create" }
  | { id: string; label: string; kind: "href"; href: string }
  /** One button that opens a small dialog with a choice of ways forward. */
  | { id: string; label: string; kind: "choose"; title: string; body: string; choices: readonly OnboardingChoice[] };

export interface OnboardingStep {
  primary: OnboardingAction;
  secondary: readonly OnboardingAction[];
}

export const onboardCopy = (code: string, fields: Parameters<typeof renderPlanCatalogLine>[1] = []) =>
  renderPlanCatalogLine(`plan-onboard-${code}`, fields);

/** Query helper shared with FarmContext's vaultHref, without importing a client component. */
function withVault(path: string, vault: Address | undefined, hash = ""): string {
  return `${vault ? `${path}?vault=${vault}` : path}${hash}`;
}

/** The stage of a wallet's selected vault, from on-chain facts only. */
export function onboardingStage(input: {
  account?: Address;
  vaultCount: number;
  hasFunds?: boolean;
  liveAgentCount?: number;
}): OnboardingStage {
  if (!input.account) return "no-wallet";
  if (input.vaultCount === 0) return "no-vault";
  if (!input.hasFunds) return "empty-vault";
  if (!input.liveAgentCount) return "funded-no-agent";
  return "agent-running";
}

/**
 * The next step for a stage. `canPair` is false where bring-your-own agents are not deployed, so that secondary
 * action is left out rather than leading to a dead end.
 */
export function onboardingStep(stage: OnboardingStage, opts: { vault?: Address; canPair: boolean }): OnboardingStep {
  const { vault, canPair } = opts;
  const hire: OnboardingAction = { id: "hire", label: onboardCopy("hire-farmhand"), kind: "href", href: withVault("/permissions", vault) };
  const pair: OnboardingAction = { id: "pair", label: onboardCopy("bring-own-agent"), kind: "href", href: withVault("/agents/pair", vault) };
  const farmhands: OnboardingAction = { id: "farmhands", label: onboardCopy("hire-farmhand"), kind: "href", href: withVault("/farmhands", vault) };
  const agentChoices = (hireAction: OnboardingAction) => (canPair ? [pair, hireAction] : [hireAction]);

  switch (stage) {
    case "no-wallet":
      return { primary: { id: "connect", label: onboardCopy("connect-wallet"), kind: "connect" }, secondary: agentChoices(farmhands) };
    case "no-vault":
      return { primary: { id: "create", label: onboardCopy("create-vault"), kind: "create" }, secondary: agentChoices(farmhands) };
    case "empty-vault":
      return {
        primary: { id: "deposit", label: onboardCopy("deposit"), kind: "href", href: withVault("/vault", vault, "#deposit-funds") },
        secondary: [],
      };
    case "funded-no-agent": {
      // One gold button, one choice: hire a Farmhand, or set up your own agent. Where pairing is not deployed, the
      // only way is a Farmhand, so the button goes straight there.
      if (!canPair) return { primary: hire, secondary: [] };
      return {
        primary: {
          id: "add-agent",
          label: onboardCopy("add-agent"),
          kind: "choose",
          title: onboardCopy("add-agent"),
          body: onboardCopy("add-agent-body"),
          choices: [
            { id: "hire", label: onboardCopy("hire-farmhand"), detail: onboardCopy("hire-detail"), href: withVault("/permissions", vault) },
            { id: "own", label: onboardCopy("bring-own-agent"), detail: onboardCopy("own-agent-detail"), href: withVault("/agents/templates", vault) },
          ],
        },
        secondary: [],
      };
    }
    case "agent-running":
      return { primary: { id: "view", label: onboardCopy("view-vault"), kind: "href", href: withVault("/vault", vault) }, secondary: [] };
  }
}

/** The three hero cards, starting with the vault. */
export function onboardingSteps(): readonly { step: "1" | "2" | "3"; title: string; text: string }[] {
  return (["1", "2", "3"] as const).map((step) => ({
    step,
    title: onboardCopy(`step-${step}-title`),
    text: onboardCopy(`step-${step}-text`),
  }));
}

export type VaultPresence = "unknown" | "none" | "some";

/**
 * The one has-vault predicate. "none" only when a connected wallet's full, non-partial factory scan found no vault
 * and no vault is linked or selected. A linked or selected vault counts as "some". Anything else, including a scan
 * that is loading, failed or partial, is "unknown", and callers must then show the page as for an owner: never hide
 * Sign in or a hire button on a guess.
 */
export function vaultPresence(input: {
  account?: string;
  factoryDeployed: boolean;
  scanComplete: boolean;
  scanPartial: boolean;
  vaultCount: number;
  linkedVault?: boolean;
}): VaultPresence {
  if (!input.account) return "unknown";
  if (input.vaultCount > 0 || input.linkedVault) return "some";
  if (input.factoryDeployed && input.scanComplete && !input.scanPartial) return "none";
  return "unknown";
}

/** True when a connected wallet's native balance is known to be zero on a network where vaults can be created. */
export function deployNeedsGas(input: { account?: string; factoryDeployed: boolean; nativeBalance?: bigint }): boolean {
  return Boolean(input.account) && input.factoryDeployed && input.nativeBalance === 0n;
}
