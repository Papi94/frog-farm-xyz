"use client";

import "@/styles/plan.css";
import { useState, type ReactNode } from "react";
import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import { sessionMatchesPayload, type WalletSessionState } from "@/lib/auth/session";
import { shortAddress } from "@/lib/format";
import { Icon } from "../icons";
import { AddressText, Kv, Modal } from "../ui";
import { settingsHashMatches } from "./catalogAdapter";
import type { ProofResult } from "./types";

export interface ProofPillProps {
  /**
   * Typed browser EIP-712 verification result produced by C2's verifier (`@/lib/reports/verify`).
   * Omit or pass `null` / `{ status: "pending", verified: false }` when verification has not run yet.
   * Callers must never fabricate `status: "verified"` outside tests.
   */
  proof?: ProofResult | null;
  /**
   * Owner-signed settingsHash from the vault's active plan.
   * The "Matches your signed settings" chip renders ONLY when `proof?.status === "verified" && proof.verified === true`
   * AND the verified payload's `settingsHash` matches this hash.
   */
  expectedSettingsHash?: string | null;
  /**
   * Optional settingsHash from the report payload, consulted ONLY when `proof?.status === "verified" && proof.verified === true`.
   * Ignored when proof is absent, pending, or failed.
   */
  reportSettingsHash?: string | null;
  /** Optional chain config for block explorer links on reporter and operator addresses. */
  config?: ChainConfig;
  /** Plain signer name used in the pill label when verified. Defaults to "your Farmhand". */
  signerLabel?: string;
  /** Opens the proof modal initially when true. */
  defaultOpen?: boolean;
  /** Owner wallet address if this proof came from an authenticated include-mode read; null/undefined for public reads. */
  payloadSessionAddress?: Address | null;
  /** Current wallet sign-in session; authenticated owner proofs stay hidden unless this matches payloadSessionAddress. */
  walletSession?: WalletSessionState;
  className?: string;
}

/**
 * Clickable signature proof pill backed strictly by C2's typed EIP-712 `ProofResult`.
 *
 * Security invariants:
 * - Never fabricates `verified: true`.
 * - Absent, pending, or failed proofs render a neutral "Checking signature…" pill and NEVER render
 *   the "Matches your signed settings" chip, even when report and plan settings hashes are identical.
 * - Authenticated owner proofs are suppressed unless the current wallet session matches payloadSessionAddress.
 */
export function ProofPill({
  proof = null,
  expectedSettingsHash = null,
  reportSettingsHash = null,
  config,
  signerLabel = "your Farmhand",
  defaultOpen = false,
  payloadSessionAddress = null,
  walletSession,
  className = "",
}: ProofPillProps) {
  const [open, setOpen] = useState(defaultOpen);

  const sessionAllowed = sessionMatchesPayload(payloadSessionAddress, walletSession);
  const effectiveProof = sessionAllowed ? proof : null;
  const effectiveReportSettingsHash = sessionAllowed ? reportSettingsHash : null;

  const isVerified = effectiveProof?.status === "verified" && effectiveProof.verified === true;
  const isWithheld = effectiveProof?.status === "failed" && effectiveProof.failureCode === "withheld";
  const isFailed = effectiveProof?.status === "failed" && !isWithheld;
  const verifiedSettingsHash = isVerified ? (effectiveProof.settingsHash ?? effectiveReportSettingsHash) : null;
  const settingsVerifiedMatch = isVerified && settingsHashMatches(verifiedSettingsHash, expectedSettingsHash);

  const signatureSummary = isVerified
    ? "Verified in your browser"
    : isWithheld
      ? "Signed · private details withheld for vault owner"
      : isFailed
        ? "Signature did not verify"
        : "Checking signature…";

  const settingsSummary = !isVerified
    ? isWithheld
      ? "Sign in with the owner wallet to unlock details"
      : "Not confirmed until signature verifies"
    : settingsVerifiedMatch
      ? "Matches your signed settings"
      : verifiedSettingsHash
        ? "Does not match current settings"
        : "No hosted settings bound";

  const rows: [ReactNode, ReactNode][] = [
    ["Signature", signatureSummary],
    ["Signed settings", settingsSummary],
  ];

  if (effectiveProof?.grantId) {
    rows.push(["Grant", <span key="grant" className="mono">#{effectiveProof.grantId}</span>]);
  }
  if (effectiveProof?.sequence) {
    rows.push(["Report sequence", <span key="seq" className="mono">{effectiveProof.sequence}</span>]);
  }
  if (effectiveProof?.reporter) {
    rows.push(["Reporter", <AddressText key="rep" config={config} address={effectiveProof.reporter} />]);
  }
  if (effectiveProof?.operator) {
    rows.push(["Operator", <AddressText key="op" config={config} address={effectiveProof.operator} />]);
  }

  const eip712 = effectiveProof && "eip712" in effectiveProof ? effectiveProof.eip712 : undefined;
  const effectivePayloadHash = effectiveProof?.payloadHash ?? eip712?.computedPayloadHash;
  if (effectivePayloadHash) {
    rows.push([
      "Payload hash",
      <span key="ph" className="mono" title={effectivePayloadHash}>
        {shortAddress(effectivePayloadHash)}
      </span>,
    ]);
  }
  const displayedSettingsHash = effectiveProof?.settingsHash ?? effectiveReportSettingsHash;
  if (displayedSettingsHash) {
    rows.push([
      "Settings hash",
      <span key="sh" className="mono" title={displayedSettingsHash}>
        {shortAddress(displayedSettingsHash)}
      </span>,
    ]);
  }
  if (eip712?.report?.digest) {
    rows.push([
      "Report digest",
      <span key="rd" className="mono" title={eip712.report.digest}>
        {shortAddress(eip712.report.digest)}
      </span>,
    ]);
  }

  return (
    <div className={`plan-proof-row${className ? ` ${className}` : ""}`}>
      <button
        type="button"
        className={`plan-proof-pill${isVerified ? "" : " is-pending"}`}
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
      >
        <Icon name={isVerified ? "shield" : isWithheld ? "lock" : "clock"} />
        <span>
          {isVerified
            ? `Signed by ${signerLabel}`
            : isWithheld
              ? "Signed · details private"
              : isFailed
                ? "Signature did not verify"
                : "Checking signature…"}
        </span>
      </button>

      {settingsVerifiedMatch && (
        <span className="plan-settings-pill">
          <Icon name="check" />
          <span>Matches your signed settings</span>
        </span>
      )}

      {open && (
        <Modal title="Signed report proof" onClose={() => setOpen(false)}>
          <p className="muted">
            Every line in this report is signed with EIP-712 and checked in your browser. Dollar totals come from
            on-chain events.
          </p>
          <Kv rows={rows} />
        </Modal>
      )}
    </div>
  );
}
