import { concatHex, decodeFunctionData, type Address, type Hex } from "viem";
import { frogVaultAbi } from "@/abi";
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
  if (!review.canSign || review.simulation !== "passed" || !review.account) return undefined;
  if (review.mode === "custom") {
    const customTx = review.customTransaction;
    if (!customTx || customTx.inner.length === 0 || encodeMulticall(customTx.inner) !== customTx.data) return undefined;
    return {
      review, chainId: review.chainId, account: review.account, mode: "custom",
      vault: customTx.vault, data: customTx.data,
    };
  }
  if (!review.transaction) return undefined;
  return {
    review, chainId: review.chainId, account: review.account, mode: review.mode,
    vault: review.transaction.vault, data: review.transaction.data,
  };
}

export function requireHireSigningReview(
  scope: HireScope, approval: HireSigningApproval | undefined, review: HireReview,
) {
  if (!scope.ownerActions || !scope.account || !approval || review !== approval.review ||
      !review.canSign || review.simulation !== "passed" || !review.account ||
      scope.config.id !== approval.chainId || review.chainId !== approval.chainId ||
      !sameToken(review.account, approval.account) || !sameToken(scope.account, approval.account) ||
      !sameToken(scope.vault, approval.vault)) {
    throw new Error("Build and simulate a fresh transaction for this vault before signing.");
  }
  if (review.mode !== approval.mode) {
    throw new Error("The transaction preview changed. Build a fresh review.");
  }
  if (review.mode === "custom") {
    const customTx = review.customTransaction;
    if (!customTx || !sameToken(customTx.vault, approval.vault)) {
      throw new Error("Build and simulate a fresh transaction for this vault before signing.");
    }
    const inner = [...customTx.inner];
    const data = customTx.data;
    if (inner.length === 0 || data !== approval.data || encodeMulticall(inner) !== data) {
      throw new Error("The transaction preview changed. Build a fresh review.");
    }
    const hostedOp = scope.config.farmhandOperator;
    if (hostedOp) {
      for (const entry of inner) {
        const decoded = decodeFunctionData({ abi: frogVaultAbi, data: entry });
        if (decoded.functionName === "grant" && decoded.args[0].some((g) => sameToken(g.operator, hostedOp))) {
          throw new Error("Use a hosted Farmhand plan for the Frog Farm operator.");
        }
      }
    }
    return { approval, account: approval.account, data, dataSuffix: undefined, inner };
  }
  const transaction = review.transaction;
  if (!transaction || !sameToken(transaction.vault, approval.vault)) {
    throw new Error("Build and simulate a fresh transaction for this vault before signing.");
  }
  const { data, dataSuffix, settingsHash } = transaction;
  const inner = [...transaction.inner];
  if (data !== approval.data ||
      concatHex([encodeMulticall(inner), dataSuffix]) !== data || decodeSettingsTransaction(data).settingsHash !== settingsHash) {
    throw new Error("The transaction preview changed. Build a fresh review.");
  }
  return { approval, account: approval.account, data, dataSuffix, inner };
}
