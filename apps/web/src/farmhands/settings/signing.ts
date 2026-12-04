import { concatHex, type Address, type Hex } from "viem";
import { sameToken } from "@/config/hireRegistry";
import { encodeMulticall } from "@/lib/vaultCalls";
import type { HireReview, HireScope } from "./prepare";
import { decodeSettingsTransaction } from "./transaction";

export type HireSigningApproval = Readonly<{
  review: HireReview;
  chainId: number;
  account: Address;
  vault: Address;
  mode: HireReview["mode"];
  data: Hex;
}>;

/** Capture the exact bytes that passed simulation independently of the mutable review shown to the caller. */
export function captureHireSigningApproval(review: HireReview): HireSigningApproval | undefined {
  if (!review.canSign || review.simulation !== "passed" || !review.account || !review.transaction) return undefined;
  return {
    review, chainId: review.chainId, account: review.account, mode: review.mode,
    vault: review.transaction.vault, data: review.transaction.data,
  };
}

export function requireHireSigningReview(
  scope: HireScope, approval: HireSigningApproval | undefined, review: HireReview,
) {
  const transaction = review.transaction;
  if (!scope.ownerActions || !scope.account || !approval || review !== approval.review ||
      !review.canSign || review.simulation !== "passed" || !review.account || !transaction ||
      scope.config.id !== approval.chainId || review.chainId !== approval.chainId ||
      !sameToken(review.account, approval.account) || !sameToken(scope.account, approval.account) ||
      !sameToken(scope.vault, approval.vault) || !sameToken(transaction.vault, approval.vault)) {
    throw new Error("Build and simulate a fresh transaction for this vault before signing.");
  }
  const { data, dataSuffix, settingsHash } = transaction;
  const inner = [...transaction.inner];
  if (review.mode !== approval.mode || data !== approval.data ||
      concatHex([encodeMulticall(inner), dataSuffix]) !== data || decodeSettingsTransaction(data).settingsHash !== settingsHash) {
    throw new Error("The transaction preview changed. Build a fresh review.");
  }
  return { approval, account: approval.account, data, dataSuffix, inner };
}
