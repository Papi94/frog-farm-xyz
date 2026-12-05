import { parseEventLogs, type Address, type Hex, type TransactionReceipt } from "viem";
import { frogVaultAbi, frogVaultFactoryAbi } from "@/abi";
import type { VaultState } from "./chainReads";
import { activeGrants } from "./fieldStatus";
import { onboardCopy } from "./onboarding";
import type { TxState } from "./tx";

export type JourneyStepId = "connect" | "create" | "deposit" | "hire";
export type JourneyStepStatus = "done" | "current" | "upcoming";

export type JourneyAction =
  | { kind: "connect" }
  | { kind: "create" }
  | { kind: "href"; href: string };

export interface JourneyStep {
  id: JourneyStepId;
  number: 1 | 2 | 3 | 4;
  label: string;
  description: string;
  status: JourneyStepStatus;
  action: JourneyAction;
}

export interface JourneyInput {
  deployed: boolean;
  connected: boolean;
  vaults: readonly Address[];
  selectedVault?: Address;
  states: readonly (VaultState | undefined)[];
}

export interface JourneySummary {
  steps: readonly JourneyStep[];
  currentStep?: JourneyStep;
  complete: boolean;
  hasVault: boolean;
  hasBalance: boolean;
  hasActiveGrant: boolean;
  activeVault?: Address;
}

export function hasVaultBalance(state: Pick<VaultState, "tokens" | "nativeBalance"> | undefined): boolean {
  if (!state) return false;
  if (state.nativeBalance !== undefined && state.nativeBalance > 0n) return true;
  return state.tokens.some((token) => token.balance !== undefined && token.balance > 0n);
}

/**
 * Computes the 4-step guided journey purely from live on-chain vault state.
 * Every step has a real destination; once a vault exists, holds funds, and has
 * at least one active unrevoked grant, `complete` is true so the strip can
 * collapse to a quiet "Your farm is set up" badge.
 */
export function deriveJourney(input: JourneyInput): JourneySummary {
  const { deployed, connected, vaults, selectedVault, states } = input;
  const activeVault = selectedVault ?? vaults[0];
  const hasVault = deployed && connected && vaults.length > 0;
  const selectedIndex = activeVault
    ? vaults.findIndex((v) => v.toLowerCase() === activeVault.toLowerCase())
    : -1;
  const selectedState =
    (activeVault
      ? states.find((state) => state !== undefined && state.address.toLowerCase() === activeVault.toLowerCase())
      : undefined) ??
    (selectedIndex >= 0 ? states[selectedIndex] : undefined);
  const hasBalance = hasVault && hasVaultBalance(selectedState);
  const hasActiveGrant = hasVault && selectedState !== undefined && activeGrants(selectedState).length > 0;

  const doneMap: Record<JourneyStepId, boolean> = {
    connect: connected,
    create: hasVault,
    deposit: hasBalance,
    hire: hasActiveGrant,
  };

  const order: readonly JourneyStepId[] = ["connect", "create", "deposit", "hire"];
  const firstIncomplete = order.find((id) => !doneMap[id]);

  const statusOf = (id: JourneyStepId): JourneyStepStatus => {
    if (doneMap[id]) return "done";
    if (id === firstIncomplete) return "current";
    return "upcoming";
  };

  const vaultHref = (path: string, hash = "") => (activeVault ? `${path}?vault=${activeVault}${hash}` : path);

  const steps: JourneyStep[] = [
    {
      id: "connect",
      number: 1,
      label: "Connect wallet",
      description: "Connect your browser wallet. Your keys own the vault.",
      status: statusOf("connect"),
      action: { kind: "connect" },
    },
    {
      id: "create",
      number: 2,
      label: "Create your vault",
      description: "Deploy a personal smart-contract vault on-chain.",
      status: statusOf("create"),
      action: connected ? { kind: "create" } : { kind: "connect" },
    },
    {
      id: "deposit",
      number: 3,
      label: "Deposit",
      description: "Put tokens into your vault so your Farmhand has funds to trade.",
      status: statusOf("deposit"),
      action: !connected
        ? { kind: "connect" }
        : activeVault
          ? { kind: "href", href: vaultHref("/vault", "#deposit-funds") }
          : { kind: "create" },
    },
    {
      id: "hire",
      number: 4,
      label: "Add an agent",
      description: "Hire a Farmhand or connect your own agent, then sign how much it can trade, how often and until when.",
      status: statusOf("hire"),
      action: !connected
        ? { kind: "connect" }
        : activeVault
          ? { kind: "href", href: vaultHref("/permissions") }
          : { kind: "create" },
    },
  ];

  const currentStep = steps.find((step) => step.status === "current");
  const complete = deployed && connected && hasVault && hasBalance && hasActiveGrant;

  return { steps, currentStep, complete, hasVault, hasBalance, hasActiveGrant, activeVault };
}

export type SignedFlowPhase = "editing" | "in-flight" | "confirmed" | "unconfirmed" | "reverted";

/**
 * Maps a live transaction state to a clear screen phase so signing flows never
 * silently drop the user back into an empty form after submitting.
 */
export function txFlowPhase(state: TxState): SignedFlowPhase {
  switch (state.status) {
    case "signing":
    case "pending":
      return "in-flight";
    case "confirmed":
      return "confirmed";
    case "unconfirmed":
      return "unconfirmed";
    case "failed":
      return state.hash ? "reverted" : "editing";
    default:
      return "editing";
  }
}

export type SignedFlowKind = "create-vault" | "deposit" | "hire" | "withdraw" | "revoke" | "change-limits";

export interface NextStepLink {
  label: string;
  href: string;
}

export interface SignedFlowNextSteps {
  primary: NextStepLink;
  secondary: NextStepLink;
}

/** Deterministic next-step navigation after each confirmed on-chain action. */
export function nextStepAfter(
  kind: SignedFlowKind,
  vault: Address,
  options?: { hasActiveFarmhand?: boolean; canPair?: boolean },
): SignedFlowNextSteps {
  switch (kind) {
    case "create-vault":
      return {
        primary: { label: onboardCopy("deposit"), href: `/vault?vault=${vault}#deposit-funds` },
        secondary: { label: "See your vaults", href: `/?vault=${vault}` },
      };
    case "deposit":
      if (options?.hasActiveFarmhand) {
        return {
          primary: { label: "See your vaults", href: `/?vault=${vault}` },
          secondary: { label: "View activity", href: `/activity?vault=${vault}` },
        };
      }
      // A funded vault with no agent: offer both kinds of agent, as Home and the vault page do.
      return {
        primary: { label: onboardCopy("hire-farmhand"), href: `/permissions?vault=${vault}` },
        secondary: options?.canPair === false
          ? { label: "See your vaults", href: `/?vault=${vault}` }
          : { label: onboardCopy("bring-own-agent"), href: `/agents/pair?vault=${vault}` },
      };
    case "hire":
      return {
        primary: { label: "See your vaults", href: `/?vault=${vault}` },
        secondary: { label: "View activity", href: `/activity?vault=${vault}` },
      };
    case "withdraw":
    case "revoke":
      return {
        primary: { label: "Back to your vault", href: `/vault?vault=${vault}` },
        secondary: { label: "View activity", href: `/activity?vault=${vault}` },
      };
    case "change-limits":
      return {
        primary: { label: "Back to your vault", href: `/vault?vault=${vault}&tab=permissions` },
        secondary: { label: "View activity", href: `/activity?vault=${vault}` },
      };
  }
}

/** Extracts confirmed VaultCreated vault address matching the configured factory and owner. */
export function extractConfirmedVault(
  receipt: Pick<TransactionReceipt, "logs">,
  factory: Address,
  owner: Address,
): Address | undefined {
  const created = parseEventLogs({
    abi: frogVaultFactoryAbi,
    eventName: "VaultCreated",
    logs: receipt.logs,
  }).find(
    (log) =>
      log.address.toLowerCase() === factory.toLowerCase() &&
      log.args.owner.toLowerCase() === owner.toLowerCase(),
  );
  return created?.args.vault;
}

export interface ConfirmedGrantEvent {
  grantId: bigint;
  operator: Address;
  tokenIn: Address;
  tokenOut: Address;
  maxAmountPerTrade: bigint;
  totalBudget: bigint;
  expiry: bigint;
  windowSeconds?: number;
  maxExecutionsPerWindow?: number;
}

/** Extracts newly created grants (and their rate limits) from a confirmed FrogVault receipt. */
export function extractConfirmedGrants(
  receipt: Pick<TransactionReceipt, "logs">,
  vault: Address,
): ConfirmedGrantEvent[] {
  const rateLimits = new Map<bigint, { windowSeconds: number; maxExecutionsPerWindow: number }>();
  for (const log of parseEventLogs({ abi: frogVaultAbi, eventName: "GrantRateLimitSet", logs: receipt.logs })) {
    if (log.address.toLowerCase() !== vault.toLowerCase()) continue;
    rateLimits.set(log.args.grantId, {
      windowSeconds: Number(log.args.windowSeconds),
      maxExecutionsPerWindow: Number(log.args.maxExecutionsPerWindow),
    });
  }
  return parseEventLogs({
    abi: frogVaultAbi,
    eventName: "GrantCreated",
    logs: receipt.logs,
  })
    .filter((log) => log.address.toLowerCase() === vault.toLowerCase())
    .map((log) => {
      const rate = rateLimits.get(log.args.grantId);
      return {
        grantId: log.args.grantId,
        operator: log.args.operator,
        tokenIn: log.args.tokenIn,
        tokenOut: log.args.tokenOut,
        maxAmountPerTrade: log.args.maxAmountPerTrade,
        totalBudget: log.args.totalBudget,
        expiry: log.args.expiry,
        windowSeconds: rate?.windowSeconds,
        maxExecutionsPerWindow: rate?.maxExecutionsPerWindow,
      };
    });
}

export function txHashOf(state: TxState): Hex | undefined {
  return "hash" in state ? state.hash : undefined;
}
