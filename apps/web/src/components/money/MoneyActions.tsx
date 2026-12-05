"use client";

import Link from "next/link";
import { art } from "@/art/manifest";
import { SpotArt } from "@/components/SpotArt";
import { Icon } from "@/components/icons";
import { shortAddress } from "@/lib/format";
import {
  describeHeldBalances,
  findPrimaryNonStableToken,
  findPrimaryStableToken,
  formatFarmhandName,
  formatTokenRaw,
  formatUsdE6,
  formatUtcTime,
} from "./format";
import type { PlanAction } from "@/lib/money/actions";
import type { MoneyActionKind, VaultSummaryV1 } from "./types";
import { WalletPreview } from "@/components/ui/WalletPreview";

export interface MoneyActionOption {
  id: MoneyActionKind;
  kicker: string;
  title: string;
  description: string;
  buttonLabel: string;
  tone: "primary" | "secondary" | "danger";
}

export interface MoneyActionsProps {
  summary: VaultSummaryV1;
  /** Optional policy list from lib/money/actions.ts `planActions(summary)` to gate rendered actions. */
  allowedActions?: readonly PlanAction[];
  onAction?: (action: MoneyActionKind) => void;
  actionHrefs?: Partial<Record<MoneyActionKind, string>>;
  /** Optional estimated network fee label from networkFee.ts for the inline pre-wallet preview strip. */
  estimatedFeeLabel?: string;
  /** Optional network name, e.g. "Hedera testnet". */
  chainName?: string;
  /** True when the owner cancelled the last wallet prompt. */
  cancelled?: boolean;
}

const ACTION_KIND_TO_PLAN_ACTION: Record<MoneyActionKind, PlanAction> = {
  "withdraw-asset": "withdraw",
  "withdraw-stable": "withdraw",
  "withdraw-all": "withdraw-everything",
  deposit: "deposit",
  "stop-buying": "stop-buying",
  "stop-plan": "stop-plan",
  "extend-budget": "extend",
  "set-new-end-date": "set-end-date",
  "resume-plan": "resume",
  "keep-holding": "keep-holding",
};

/**
 * Derives concrete owner money actions purely from GET /v1/vaults/{vault}/summary.
 * Every label is a plain money action with zero grant IDs, zero operator addresses, and zero agent-switching prompts.
 */
export function deriveMoneyActions(summary: VaultSummaryV1): MoneyActionOption[] {
  const plan = summary.plan;
  const isHostedUnverified = Boolean(
    plan && plan.kind === "hosted" && (plan.settingsStatus === "missing" || plan.settingsStatus === "invalid"),
  );
  const farmhandName = plan ? formatFarmhandName(plan.farmhand, plan.kind, plan.settingsStatus) : null;
  const primaryAsset = findPrimaryNonStableToken(summary);
  const primaryStable = findPrimaryStableToken(summary);
  const heldBalances = describeHeldBalances(summary.money.byToken);

  const hasAssetBalance = Boolean(primaryAsset && BigInt(primaryAsset.balanceNowRaw) > 0n);
  const hasAnyBalance = summary.money.byToken.some((token) => BigInt(token.balanceNowRaw) > 0n);

  const liveBuyGrants =
    plan && plan.state !== "finished"
      ? plan.grants.filter((grant) => grant.role === "buy" && !grant.revoked)
      : [];
  const liveSellGrants =
    plan && plan.state !== "finished"
      ? plan.grants.filter((grant) => grant.role === "sell" && !grant.revoked)
      : [];
  const hasLiveBuy = liveBuyGrants.length > 0;
  const hasLiveSell = liveSellGrants.length > 0;
  const isTrenchDigger = !isHostedUnverified && plan?.farmhand === "trench-digger";
  const isByo = plan?.kind === "byo";

  const options: MoneyActionOption[] = [];

  if (hasAssetBalance && primaryAsset) {
    const amountLabel = formatTokenRaw(primaryAsset.balanceNowRaw, primaryAsset.decimals, primaryAsset.symbol);
    const hasFreshWorth =
      primaryAsset.priceStatus === "fresh" &&
      primaryAsset.worthTodayUsdE6 !== null &&
      BigInt(primaryAsset.worthTodayUsdE6) > 0n;
    const usdPrefix = hasFreshWorth
      ? `${formatUsdE6(primaryAsset.worthTodayUsdE6!)} of ${primaryAsset.symbol}`
      : amountLabel;
    const staleSuffix = primaryAsset.priceStatus === "stale" ? " Price unavailable right now." : "";
    options.push({
      id: "withdraw-asset",
      kicker: `TAKE BOUGHT ${primaryAsset.symbol.toUpperCase()}`,
      title: `Withdraw ${usdPrefix}`,
      description: hasLiveBuy
        ? `Moves your ${amountLabel} straight to your wallet. Stop buying first if you want your plan to stop using remaining cash.${staleSuffix}`
        : `Moves your ${amountLabel} straight to your wallet.${staleSuffix}`,
      buttonLabel: `Withdraw ${usdPrefix}`,
      tone: "primary",
    });
  }

  if (plan && plan.state === "running" && plan.activity === "no-cash") {
    const stableSymbol = primaryStable?.symbol ?? plan.assets[0]?.stable.symbol ?? "cash";
    options.push({
      id: "deposit",
      kicker: "ADD CASH",
      title: `Deposit ${stableSymbol}`,
      description: `Adds ${stableSymbol} so your plan has enough cash for the next trade. Only you can withdraw.`,
      buttonLabel: `Deposit ${stableSymbol}`,
      tone: options.length === 0 ? "primary" : "secondary",
    });
  }

  if (plan && plan.state !== "finished" && (hasLiveBuy || hasLiveSell)) {
    const stopLabel = isByo
      ? "Stop your agent"
      : isHostedUnverified
        ? "Stop this plan"
        : isTrenchDigger && hasLiveBuy
          ? "Stop buying"
          : `Stop ${farmhandName ?? "plan"}`;
    const stopId: MoneyActionKind = isTrenchDigger && hasLiveBuy ? "stop-buying" : "stop-plan";
    const heldStaySentence = hasAnyBalance
      ? isTrenchDigger && hasLiveBuy && hasLiveSell
        ? `Your ${heldBalances} stay in your vault until you withdraw or take profit.`
        : `Your ${heldBalances} stay in your vault until you withdraw.`
      : "Your vault is currently empty.";
    const stopDescription = isTrenchDigger && hasLiveBuy
      ? `Stops all future buys on-chain right now. ${heldStaySentence}`
      : `Stops all future trades on-chain right now. ${heldStaySentence}`;
    options.push({
      id: stopId,
      kicker: "STOP THIS PLAN",
      title: stopLabel,
      description: stopDescription,
      buttonLabel: stopLabel,
      tone: "danger",
    });
  }

  if (plan && plan.kind === "hosted" && plan.state === "parked") {
    options.push({
      id: "resume-plan",
      kicker: "RESUME PLAN",
      title: "Let it trade again",
      description: `Sign new limits so ${farmhandName ?? "your plan"} can trade again.`,
      buttonLabel: "Let it trade again",
      tone: "primary",
    });
  } else if (plan && plan.kind === "hosted" && (plan.state === "running" || plan.endReason === "budget-used")) {
    options.push({
      id: "extend-budget",
      kicker: "KEEP PLAN GOING",
      title: "Extend the budget",
      description: "Replaces your current limits in one wallet confirmation with a larger budget or a later end date.",
      buttonLabel: "Extend the budget",
      tone: "secondary",
    });
  } else if (plan && plan.kind === "hosted" && plan.endReason === "ended-on-date") {
    options.push({
      id: "set-new-end-date",
      kicker: "KEEP PLAN GOING",
      title: "Set a new end date",
      description: "Signs fresh trading limits in one wallet confirmation with a new end date.",
      buttonLabel: "Set a new end date",
      tone: "secondary",
    });
  }

  if (hasAnyBalance) {
    options.push({
      id: "withdraw-all",
      kicker: "EMPTY VAULT",
      title: "Take my money out",
      description: hasLiveBuy
        ? `Moves your ${heldBalances} back to your wallet. Stop buying first if you plan to deposit again later.`
        : `Moves your ${heldBalances} back to your wallet.`,
      buttonLabel: "Take my money out",
      tone: options.length === 0 ? "primary" : "secondary",
    });
  } else if (!options.some((opt) => opt.id === "deposit")) {
    options.push({
      id: "deposit",
      kicker: "FUND VAULT",
      title: "Deposit funds",
      description: "Send tokens from your wallet into your vault. Only you can withdraw.",
      buttonLabel: "Deposit funds",
      tone: "primary",
    });
  }

  return options;
}

/**
 * One gold action per tab: while a plan is still running, a withdrawal is a secondary choice in wood. Gold stays for
 * funding and for an ended plan, where taking the money out is the main next step.
 */
export function actionButtonClass(tone: MoneyActionOption["tone"], option?: MoneyActionKind, planRunning = false): string {
  if (tone === "primary" && planRunning && option?.startsWith("withdraw")) return "game-btn game-btn-wood game-btn-sm game-btn-block";
  if (tone === "primary") return "game-btn game-btn-gold game-btn-sm game-btn-block";
  if (tone === "danger") return "game-btn game-btn-danger game-btn-sm game-btn-block";
  return "game-btn game-btn-wood game-btn-sm game-btn-block";
}

/**
 * Owner money actions panel answering "What can I do with my money right now?".
 * Every action operates on money and the plan in plain words, paired with an inline pre-MetaMask preview strip.
 */
export function MoneyActions({
  summary,
  allowedActions,
  onAction,
  actionHrefs,
  estimatedFeeLabel,
  chainName,
  cancelled = false,
}: MoneyActionsProps) {
  const derived = deriveMoneyActions(summary);
  const allowedSet = allowedActions ? new Set(allowedActions) : null;
  const options = allowedSet
    ? derived.filter((option) => allowedSet.has(ACTION_KIND_TO_PLAN_ACTION[option.id]))
    : derived;
  const hasTakeProfit = summary.plan?.settings?.exit?.mode === "takeProfit";
  const planRunning = Boolean(summary.plan && summary.plan.state !== "finished");
  const sourceBadge = summary.money.pricing.oldestPriceAt
    ? `On-chain block ${summary.asOf.block} · Chainlink ${formatUtcTime(summary.money.pricing.oldestPriceAt)}`
    : `On-chain block ${summary.asOf.block}`;

  return (
    <section className="vault-ledger" aria-label="What can I do with my money right now">
      <header className="vault-ledger-rail money-actions-rail">
        <div className="money-actions-head">
          <SpotArt asset={art.priceGuardScale} className="money-actions-art" />
          <div>
            <h2>What can I do with my money right now?</h2>
            <p className="small muted">
              {hasTakeProfit
                ? "Your tokens stay in your vault until you move them out or your take-profit target sells them. Only you can withdraw."
                : "Your tokens stay in your vault until you move them out. Only you can withdraw."}
            </p>
          </div>
        </div>
        <p className="small muted">
          {sourceBadge} · <Icon name="lock" /> Only you can withdraw
        </p>
      </header>

      <div className="money-actions-body">
        {options.length > 0 ? (
          <div className="money-actions-grid" role="group" aria-label="Owner money actions">
            {options.map((option) => {
              const href = actionHrefs?.[option.id];
              return (
                <article key={option.id} className="fh-qa-tile money-action-tile">
                  <div className="money-action-copy">
                    <span className="fh-qa-kicker">{option.kicker}</span>
                    <h3>{option.title}</h3>
                    <p className="small muted">{option.description}</p>
                  </div>
                  <div className="money-action-cta">
                    {href && !onAction ? (
                      <Link className={actionButtonClass(option.tone, option.id, planRunning)} href={href}>
                        {option.buttonLabel}
                      </Link>
                    ) : (
                      <button
                        type="button"
                        className={actionButtonClass(option.tone, option.id, planRunning)}
                        onClick={() => onAction?.(option.id)}
                      >
                        {option.buttonLabel}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <p className="small muted">
            {summary.overlap
              ? "Stop the older overlapping plan above before changing this vault plan."
              : "No additional money actions are available right now."}
          </p>
        )}

        {cancelled && (
          <WalletPreview
            variant="strip"
            whatThisDoes={`Every review states what changes on Vault ${shortAddress(summary.vault)} before you confirm.`}
            targetAddress={summary.vault}
            targetLabel="your vault"
            estimatedFeeLabel={estimatedFeeLabel}
            chainName={chainName}
            cancelled={cancelled}
          />
        )}
      </div>
    </section>
  );
}
