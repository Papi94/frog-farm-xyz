import type { HireReviewSnapshot } from "@/components/HireWorkspace";
import { isMetaMaskCancelError } from "@/components/HireWorkspace";
import type { HireReview } from "@/farmhands/settings/prepare";
import type { checkHostedHireGuard } from "@/lib/currentSettingsState";
import { errorMessage } from "@/lib/errors";
import type { SetupPreview } from "@/lib/preview";
import type { RouteAvailability } from "@/lib/routeAvailability";
import type { TxOutcome } from "@/lib/tx";
import type { VaultCall } from "@/lib/vaultCalls";

type HostedHireGuardResult = ReturnType<typeof checkHostedHireGuard>;

export interface BuiltHireReview extends HireReviewSnapshot {
  calls?: VaultCall[];
  hireReview?: HireReview;
}

export function buildHostedBuiltReview(input: {
  key: string;
  hireReview: HireReview;
  ownerActions: boolean;
  preview?: SetupPreview;
  estimatedFee?: string;
}): BuiltHireReview {
  const { key, hireReview, ownerActions, preview, estimatedFee } = input;
  const blockingErrors = hireReview.checks
    .filter((c) => c.severity === "blocking" && c.code !== "simulation-failed")
    .map((c) => c.text);
  const warnings = hireReview.checks.filter((c) => c.severity === "warning").map((c) => c.text);
  const simFailedCheck = hireReview.checks.find((c) => c.code === "simulation-failed");
  const simulation: BuiltHireReview["simulation"] =
    hireReview.simulation === "passed"
      ? { ok: true }
      : hireReview.simulation === "failed"
        ? { ok: false, error: simFailedCheck?.text ?? "Transaction simulation failed." }
        : !ownerActions
          ? { skipped: "Connect the vault owner wallet on this network to simulate." }
          : undefined;

  const signedPlan = hireReview.plan;
  const permit = signedPlan ?? hireReview.permit;

  return {
    key,
    errors: blockingErrors,
    warnings,
    calls: hireReview.transaction?.calls,
    preview,
    simulation,
    checks: hireReview.checks,
    limitsStatement: permit?.limits.statement,
    plan: signedPlan,
    transaction: hireReview.transaction,
    canSign: hireReview.canSign,
    estimatedFee,
    hireReview,
  };
}

export function buildCustomBuiltReview(input: {
  key: string;
  errors: readonly string[];
  warnings: readonly string[];
  hireReview: HireReview;
  ownerActions: boolean;
  preview?: SetupPreview;
  routeChecks?: readonly RouteAvailability[];
  estimatedFee?: string;
}): BuiltHireReview {
  const { key, errors, warnings, hireReview, ownerActions, preview, routeChecks, estimatedFee } = input;
  const simFailedCheck = hireReview.checks.find((c) => c.code === "simulation-failed");
  const simulation: BuiltHireReview["simulation"] =
    hireReview.simulation === "passed"
      ? { ok: true }
      : hireReview.simulation === "failed"
        ? { ok: false, error: simFailedCheck?.text ?? "Transaction simulation failed." }
        : !ownerActions
          ? { skipped: "Connect the vault owner wallet on this network to simulate." }
          : undefined;

  return {
    key,
    errors,
    warnings,
    calls: hireReview.customTransaction?.calls,
    preview,
    simulation,
    checks: hireReview.checks,
    routeChecks,
    canSign: hireReview.canSign,
    estimatedFee,
    hireReview,
  };
}

export interface ExecuteHireSignInput {
  currentReview: BuiltHireReview | null;
  guard: HostedHireGuardResult;
  canAtomicReplace: boolean;
  signReview: (review: HireReview) => Promise<TxOutcome>;
  setReview: (next: BuiltHireReview | null) => void;
  setReviewError: (msg: string | undefined) => void;
  setAcknowledged: (checked: boolean) => void;
  setWalletCancelled: (cancelled: boolean) => void;
  resetTx: () => void;
}

export type ExecuteHireSignResult =
  | { status: "skipped" }
  | { status: "blocked"; reason: string }
  | { status: "cancelled" }
  | { status: "error"; error: string }
  | { status: "not-sent" }
  | { status: "submitted"; outcome: Exclude<TxOutcome, { kind: "not-sent" }> };

/**
 * Shared sign handler used by PermissionsScreen for BOTH hosted and custom/BYO hires.
 * Enforces `currentReview.calls` + `currentReview.hireReview` (`requireHireSigningReview`)
 * and retains the review when the user cancels in MetaMask so the cancel line stays visible.
 */
export async function executeHireSign(input: ExecuteHireSignInput): Promise<ExecuteHireSignResult> {
  const {
    currentReview,
    guard,
    canAtomicReplace,
    signReview,
    setReview,
    setReviewError,
    setAcknowledged,
    setWalletCancelled,
    resetTx,
  } = input;

  if (
    !currentReview?.calls ||
    currentReview.calls.length === 0 ||
    !currentReview.simulation ||
    !("ok" in currentReview.simulation) ||
    !currentReview.simulation.ok
  ) {
    return { status: "skipped" };
  }

  if (guard.blocked && !(guard.kind === "already-hired" && canAtomicReplace)) {
    setReviewError(guard.reason);
    return { status: "blocked", reason: guard.reason };
  }

  if (!currentReview.hireReview || !currentReview.hireReview.canSign) {
    const reason = "Build and simulate a fresh transaction for this vault before signing.";
    setReviewError(reason);
    return { status: "blocked", reason };
  }

  setReviewError(undefined);
  setWalletCancelled(false);

  let outcome: TxOutcome;
  try {
    outcome = await signReview(currentReview.hireReview);
  } catch (e) {
    const msg = errorMessage(e);
    if (isMetaMaskCancelError(msg)) {
      setWalletCancelled(true);
      setReviewError(undefined);
      return { status: "cancelled" };
    }
    resetTx();
    setWalletCancelled(false);
    setReviewError(msg);
    setReview(null);
    setAcknowledged(false);
    return { status: "error", error: msg };
  }

  if (outcome.kind !== "not-sent") {
    setReview(null);
    setAcknowledged(false);
    setWalletCancelled(false);
    return { status: "submitted", outcome };
  }

  return { status: "not-sent" };
}
