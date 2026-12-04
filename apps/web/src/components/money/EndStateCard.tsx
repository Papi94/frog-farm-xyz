"use client";

import Link from "next/link";
import { art, type ArtAsset } from "@/art/manifest";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { Notice } from "@/components/ui";
import {
  deriveEndStateKind,
  describeHeldBalances,
  findPrimaryNonStableToken,
  findPrimaryStableToken,
  formatFarmhandName,
  formatPriceE8,
  formatTokenRaw,
  formatUsdE6,
  formatUtcDate,
  formatUtcDateTime,
  formatUtcTime,
} from "./format";
import type { MoneyActionKind, PlanEndStateKind, VaultSummaryV1 } from "./types";

export interface EndStateActionButton {
  id: MoneyActionKind;
  label: string;
  description: string;
  tone: "primary" | "secondary" | "danger";
}

export interface EndStateViewModel {
  kind: PlanEndStateKind;
  stageClass: "flow-stage-done" | "flow-stage-flight" | "flow-stage-unconfirmed" | "flow-stage-reverted";
  pillClass: "flow-stage-pill-done" | "flow-stage-pill-wait" | "flow-stage-pill-warn" | "flow-stage-pill-danger";
  pillLabel: string;
  title: string;
  body: string;
  artwork: ArtAsset;
  honestyNote?: string;
  sourceBadge: string;
  actions: readonly EndStateActionButton[];
}

export interface EndStateCardProps {
  summary: VaultSummaryV1;
  /** Optional explicit end state to render; defaults to deriveEndStateKind(summary.plan). */
  state?: PlanEndStateKind;
  onAction?: (action: MoneyActionKind) => void;
  actionHrefs?: Partial<Record<MoneyActionKind, string>>;
}

function withdrawTokenLabel(
  token: { symbol: string; decimals: number; balanceNowRaw: string; worthTodayUsdE6: string | null } | undefined,
  fallbackSymbol: string,
): string {
  if (!token) return `Withdraw ${fallbackSymbol}`;
  if (token.worthTodayUsdE6 !== null && BigInt(token.worthTodayUsdE6) > 0n) {
    return `Withdraw ${formatUsdE6(token.worthTodayUsdE6)} of ${token.symbol}`;
  }
  return `Withdraw ${formatTokenRaw(token.balanceNowRaw, token.decimals, token.symbol)}`;
}

/**
 * Computes the exact plain-language copy and money-only actions for all seven end and attention states:
 * took-profit, budget-used, ended-on-date, stopped, parked, sell-only, and no-cash.
 */
export function buildEndStateView(
  summary: VaultSummaryV1,
  stateOverride?: PlanEndStateKind,
): EndStateViewModel | null {
  const plan = summary.plan;
  const kind = stateOverride ?? deriveEndStateKind(plan);
  if (!kind) return null;

  const farmhandName = plan ? formatFarmhandName(plan.farmhand, plan.kind, plan.settingsStatus) : "Your plan";
  const primaryAsset = findPrimaryNonStableToken(summary);
  const primaryStable = findPrimaryStableToken(summary);
  const planAsset = plan?.assets[0];
  const assetSymbol = primaryAsset?.symbol ?? planAsset?.asset.symbol ?? "asset";
  const stableSymbol = primaryStable?.symbol ?? planAsset?.stable.symbol ?? "cash";

  const hasAssetBalance = Boolean(primaryAsset && BigInt(primaryAsset.balanceNowRaw) > 0n);
  const hasStableBalance = Boolean(primaryStable && BigInt(primaryStable.balanceNowRaw) > 0n);
  const balancesText = describeHeldBalances(summary.money.byToken);

  const sourceBadge = summary.money.pricing.oldestPriceAt
    ? `On-chain block ${summary.asOf.block} · Chainlink ${formatUtcTime(summary.money.pricing.oldestPriceAt)}`
    : `On-chain block ${summary.asOf.block}`;

  const buyGrants = plan?.grants.filter((grant) => grant.role === "buy") ?? [];
  const totalBuyBudgetRaw = buyGrants.reduce((sum, grant) => sum + BigInt(grant.totalBudgetRaw), 0n);
  const stableDecimals = planAsset?.stable.decimals ?? primaryStable?.decimals ?? 6;
  const buyBudgetText =
    totalBuyBudgetRaw > 0n ? formatTokenRaw(totalBuyBudgetRaw.toString(), stableDecimals, stableSymbol) : null;

  switch (kind) {
    case "took-profit": {
      const upPct = plan?.settings?.exit?.mode === "takeProfit"
        ? plan.settings.exit.upPct
        : planAsset?.takeProfit?.upPct;
      const sellSharePct = plan?.settings?.exit?.mode === "takeProfit" ? plan.settings.exit.sellSharePct : undefined;
      const title = upPct ? `Took profit at +${upPct}%` : "Finished and took profit";
      const sharePhrase = sellSharePct === 100 ? "your bought position" : sellSharePct ? `${sellSharePct}% of your bought ${assetSymbol}` : `your bought ${assetSymbol}`;
      const withdrawCashLabel = hasStableBalance
        ? withdrawTokenLabel(primaryStable, stableSymbol)
        : "Take my money out";

      const actions: EndStateActionButton[] = [];
      if (hasStableBalance) {
        actions.push({
          id: "withdraw-stable",
          label: withdrawCashLabel,
          description: `Moves ${formatTokenRaw(primaryStable!.balanceNowRaw, primaryStable!.decimals, stableSymbol)} straight to your wallet.`,
          tone: "primary",
        });
      }
      actions.push({
        id: "withdraw-all",
        label: "Take my money out",
        description: `Moves ${balancesText} back to your wallet.`,
        tone: hasStableBalance ? "secondary" : "primary",
      });
      actions.push({
        id: "keep-holding",
        label: "Keep holding in vault",
        description: "Leaves your balances in your vault with zero active buying.",
        tone: "secondary",
      });

      return {
        kind,
        stageClass: "flow-stage-done",
        pillClass: "flow-stage-pill-done",
        pillLabel: "Finished · took profit",
        title,
        body: `${farmhandName} sold ${sharePhrase} and stopped buying. Your vault holds ${balancesText}.`,
        artwork: art.vaultBarnChest,
        sourceBadge,
        actions,
      };
    }

    case "budget-used": {
      const avgText =
        planAsset?.book?.avgCostE8 && planAsset.book.bought !== "0"
          ? ` Bought ${formatTokenRaw(planAsset.book.bought, planAsset.asset.decimals, assetSymbol)} at an average of ${formatPriceE8(planAsset.book.avgCostE8)}.`
          : "";
      const actions: EndStateActionButton[] = [];
      if (hasAssetBalance) {
        actions.push({
          id: "withdraw-asset",
          label: withdrawTokenLabel(primaryAsset, assetSymbol),
          description: `Moves your ${formatTokenRaw(primaryAsset!.balanceNowRaw, primaryAsset!.decimals, assetSymbol)} to your wallet.`,
          tone: "primary",
        });
      }
      actions.push({
        id: "extend-budget",
        label: "Add more budget",
        description: "Replaces your limits in one signature so buying can continue.",
        tone: hasAssetBalance ? "secondary" : "primary",
      });
      actions.push({
        id: "withdraw-all",
        label: "Take my money out",
        description: `Moves ${balancesText} back to your wallet.`,
        tone: "secondary",
      });

      return {
        kind,
        stageClass: "flow-stage-unconfirmed",
        pillClass: "flow-stage-pill-warn",
        pillLabel: "Budget used up",
        title: buyBudgetText ? `${buyBudgetText} budget spent` : "Buy budget spent",
        body: `${farmhandName} used its whole buy budget.${avgText} No new buys can run. Your tokens stay in your vault until you withdraw.`,
        artwork: art.seedSatchel,
        sourceBadge,
        actions,
      };
    }

    case "ended-on-date": {
      const endDateTitle = plan?.endsAt ? `Ended ${formatUtcDate(plan.endsAt)}` : "End date reached";
      const endDateExact = plan?.endsAt ? formatUtcDateTime(plan.endsAt) : "its end time";
      return {
        kind,
        stageClass: "flow-stage-unconfirmed",
        pillClass: "flow-stage-pill-warn",
        pillLabel: "End date reached",
        title: endDateTitle,
        body: `Your on-chain permission passed ${endDateExact}. No more trades can run. Your ${balancesText} stay in your vault.`,
        artwork: art.fieldRest,
        sourceBadge,
        actions: [
          {
            id: "withdraw-all",
            label: "Take my money out",
            description: `Moves ${balancesText} back to your wallet.`,
            tone: "primary",
          },
          {
            id: "set-new-end-date",
            label: "Set a new end date",
            description: "Signs fresh limits so this plan can keep going.",
            tone: "secondary",
          },
          {
            id: "keep-holding",
            label: "Keep holding in vault",
            description: "Leaves your balances in your vault with no active plan.",
            tone: "secondary",
          },
        ],
      };
    }

    case "stopped": {
      const actions: EndStateActionButton[] = [];
      if (hasAssetBalance) {
        actions.push({
          id: "withdraw-asset",
          label: withdrawTokenLabel(primaryAsset, assetSymbol),
          description: `Moves your ${formatTokenRaw(primaryAsset!.balanceNowRaw, primaryAsset!.decimals, assetSymbol)} to your wallet.`,
          tone: "primary",
        });
      }
      actions.push({
        id: "withdraw-all",
        label: "Take my money out",
        description: `Moves ${balancesText} back to your wallet.`,
        tone: hasAssetBalance ? "secondary" : "primary",
      });

      return {
        kind,
        stageClass: "flow-stage-reverted",
        pillClass: "flow-stage-pill-danger",
        pillLabel: "Plan stopped",
        title: `${farmhandName} stopped`,
        body: `${farmhandName} stopped. No more trades can run. Your ${balancesText} are in your vault.`,
        artwork: art.permissionGate,
        sourceBadge,
        actions,
      };
    }

    case "parked": {
      const exitToCash = plan?.settings?.onPark === "exit-to-cash";
      const onParkSentence = exitToCash
        ? ` Per your setup, it moved back to ${stableSymbol} before pausing.`
        : ` Your ${balancesText} stay in your vault while paused.`;
      return {
        kind,
        stageClass: "flow-stage-reverted",
        pillClass: "flow-stage-pill-danger",
        pillLabel: "Paused at your loss stop",
        title: "Paused at your loss stop",
        body: `${farmhandName} paused and will not open new trades until you decide.${onParkSentence}`,
        artwork: art.weathervaneResting,
        honestyNote: "Pausing is the runner's own rule. Click Stop for good to block trades on-chain right now.",
        sourceBadge,
        actions: [
          {
            id: "resume-plan",
            label: "Let it trade again",
            description: "Signs a fresh permission update so trading can continue.",
            tone: "primary",
          },
          {
            id: "stop-plan",
            label: "Stop for good",
            description: "Revokes trading permissions on-chain permanently.",
            tone: "danger",
          },
          {
            id: "withdraw-all",
            label: "Take my money out",
            description: `Moves ${balancesText} back to your wallet.`,
            tone: "secondary",
          },
        ],
      };
    }

    case "sell-only": {
      const actions: EndStateActionButton[] = [
        {
          id: "stop-plan",
          label: `Stop ${farmhandName}`,
          description: "Stops remaining sell permissions on-chain right now.",
          tone: "danger",
        },
        {
          id: "withdraw-all",
          label: "Take my money out",
          description: `Moves ${balancesText} back to your wallet.`,
          tone: "primary",
        },
      ];
      if (hasAssetBalance) {
        actions.push({
          id: "withdraw-asset",
          label: withdrawTokenLabel(primaryAsset, assetSymbol),
          description: `Moves your ${formatTokenRaw(primaryAsset!.balanceNowRaw, primaryAsset!.decimals, assetSymbol)} to your wallet.`,
          tone: "secondary",
        });
      }

      return {
        kind,
        stageClass: "flow-stage-flight",
        pillClass: "flow-stage-pill-wait",
        pillLabel: "Buying stopped",
        title: "Buying is stopped",
        body: `Buying is stopped. ${farmhandName} can still move your ${assetSymbol} to cash. Your vault holds ${balancesText}.`,
        artwork: art.priceGuardScale,
        sourceBadge,
        actions,
      };
    }

    case "no-cash": {
      const stableLeftText = primaryStable
        ? formatTokenRaw(primaryStable.balanceNowRaw, primaryStable.decimals, stableSymbol)
        : `0.00 ${stableSymbol}`;
      const actions: EndStateActionButton[] = [
        {
          id: "deposit",
          label: `Deposit ${stableSymbol}`,
          description: `Adds ${stableSymbol} so your plan has enough cash for the next buy.`,
          tone: "primary",
        },
        {
          id: "stop-buying",
          label: "Stop buying",
          description: "Revokes future buy permissions on-chain right now.",
          tone: "danger",
        },
        {
          id: hasAssetBalance ? "withdraw-asset" : "withdraw-all",
          label: hasAssetBalance ? withdrawTokenLabel(primaryAsset, assetSymbol) : "Take my money out",
          description: hasAssetBalance
            ? `Moves your ${formatTokenRaw(primaryAsset!.balanceNowRaw, primaryAsset!.decimals, assetSymbol)} straight to your wallet.`
            : `Moves ${balancesText} back to your wallet.`,
          tone: "secondary",
        },
      ];

      return {
        kind,
        stageClass: "flow-stage-flight",
        pillClass: "flow-stage-pill-wait",
        pillLabel: "Out of cash",
        title: `Less ${stableSymbol} than one buy needs`,
        body: `Your vault has ${stableLeftText} left, which is less than one trade needs. Deposit ${stableSymbol} to keep buying, stop buying, or withdraw.`,
        artwork: art.seedSatchel,
        sourceBadge,
        actions,
      };
    }
  }
}

function buttonClassFor(tone: EndStateActionButton["tone"]): string {
  if (tone === "primary") return "game-btn game-btn-gold game-btn-sm";
  if (tone === "danger") return "btn btn-danger btn-small";
  return "game-btn game-btn-wood game-btn-sm";
}

/**
 * Plan ending and attention card covering took-profit, budget-used, ended-on-date, stopped, parked, sell-only,
 * and no-cash. Offers plain money actions only, never grant IDs, operator addresses, or "switch Farmhand" prompts.
 */
export function EndStateCard({ summary, state, onAction, actionHrefs }: EndStateCardProps) {
  const view = buildEndStateView(summary, state);
  if (!view) return null;

  return (
    <article
      className={`flow-stage-card ${view.stageClass}`}
      data-end-state={view.kind}
      aria-label={`${view.pillLabel}: ${view.title}`}
    >
      <div className="flow-stage-art-wrap">
        <SpotArt asset={view.artwork} className="flow-stage-art" priority />
      </div>

      <div className="flow-stage-copy">
        <div className="money-end-state-head">
          <span className={`flow-stage-pill ${view.pillClass}`}>
            <Icon name={view.kind === "took-profit" ? "check" : view.kind === "parked" || view.kind === "stopped" ? "gate" : "clock"} />
            {view.pillLabel}
          </span>
          <span className="badge">{view.sourceBadge}</span>
        </div>

        <h3>{view.title}</h3>
        <p className="flow-stage-summary">{view.body}</p>

        {view.honestyNote && <Notice kind="warning">{view.honestyNote}</Notice>}

        <ol className="flow-done-list">
          {view.actions.map((item) => (
            <li key={item.id}>
              <strong>{item.label}:</strong> {item.description}
            </li>
          ))}
        </ol>

        <div className="flow-stage-actions">
          {view.actions.map((item) => {
            const href = actionHrefs?.[item.id];
            if (href && !onAction) {
              return (
                <Link key={item.id} className={buttonClassFor(item.tone)} href={href}>
                  {item.label}
                </Link>
              );
            }
            return (
              <button
                key={item.id}
                type="button"
                className={buttonClassFor(item.tone)}
                onClick={() => onAction?.(item.id)}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {summary.testnet && (
          <p className="small muted">Testnet values use Chainlink test feeds and have no real dollar value.</p>
        )}
      </div>
    </article>
  );
}
