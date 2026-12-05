import type { Address, PublicClient } from "viem";
import { sameToken } from "@/config/hireRegistry";
import { PermitPriceError, type PermitPriceCheck } from "@/farmhands/settings/validation";
import { errorMessage } from "../errors";
import { buildExtendPlan, buildSetPlanEndDate, simulateMoneyAction, type MoneyPlanContext, type MoneyRenewal } from "./builders";

export type MoneyRenewalIntent = { context: MoneyPlanContext } & (
  | { kind: "extend-budget"; additions: ReadonlyMap<bigint, bigint>; expiry?: bigint }
  | { kind: "set-new-end-date"; expiry: bigint }
);

type MoneyRenewalScope = {
  chainId: number;
  vault: Address;
  account?: Address;
  ownerActions: boolean;
};

export type MoneyRenewalReview =
  | { canSign: false; priceChecks: readonly PermitPriceCheck[]; error: string }
  | { canSign: true; priceChecks: readonly PermitPriceCheck[]; renewal: MoneyRenewal };

export function blockedRenewalReview(error: unknown): MoneyRenewalReview {
  return {
    canSign: false,
    priceChecks: error instanceof PermitPriceError ? [error.check] : [],
    error: errorMessage(error),
  };
}

export function requireReviewedRenewal(scope: MoneyRenewalScope, review?: MoneyRenewalReview): MoneyRenewal {
  if (!review?.canSign) throw new Error(review?.error ?? "Review and simulate the renewal before signing.");
  const renewal = review.renewal;
  if (!scope.ownerActions || !scope.account || scope.chainId !== renewal.settings.chainId ||
      !sameToken(scope.vault, renewal.vault) || !sameToken(scope.account, renewal.owner)) {
    throw new Error("Connect the owner of the reviewed vault on its network.");
  }
  return renewal;
}

/** Build and simulate an owner renewal. A blocking check has no transaction to hand to the wallet. */
export async function prepareMoneyRenewalReview(
  client: Pick<PublicClient, "call">, scope: MoneyRenewalScope, intent: MoneyRenewalIntent,
): Promise<MoneyRenewalReview> {
  const { config, state } = intent.context;
  if (!scope.ownerActions || !scope.account || config.id !== scope.chainId ||
      !sameToken(scope.vault, state.address) || !sameToken(scope.account, state.owner)) {
    return blockedRenewalReview(new Error("Connect the owner of the reviewed vault on its network."));
  }
  try {
    const renewal = intent.kind === "extend-budget"
      ? buildExtendPlan(intent.context, intent.additions, intent.expiry)
      : buildSetPlanEndDate(intent.context, intent.expiry);
    await simulateMoneyAction(client, renewal);
    return { canSign: true, priceChecks: renewal.priceChecks, renewal };
  } catch (error) {
    return blockedRenewalReview(error);
  }
}
