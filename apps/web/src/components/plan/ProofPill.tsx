"use client";

import "@/styles/plan.css";
import { useState, type ReactNode } from "react";
import type { ChainConfig } from "@/config/chains";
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
  className?: string;
}

/**
 * Clickable signature proof pill backed strictly by C2's typed EIP-712 `ProofResult`.
 *
 * Security invariants:
 * - Never fabricates `verified: true`.
 * - Absent, pending, or failed proofs render a neutral "Not verified yet" pill and NEVER render
 *   the "Matches your signed settings" chip, even when report and plan settings hashes are identical.
 */
export function ProofPill({
  proof = null,
  expectedSettingsHash = null,
  reportSettingsHash = null,
  config,
  signerLabel = "your Farmhand",
  defaultOpen = false,
  className = "",
}: ProofPillProps) {
  const [open, setOpen] = useState(defaultOpen);

  const isVerified = proof?.status === "verified" && proof.verified === true;
  const isWithheld = proof?.status === "failed" && proof.failureCode === "withheld";
  const isFailed = proof?.status === "failed" && !isWithheld;
  const verifiedSettingsHash = isVerified ? (proof.settingsHash ?? reportSettingsHash) : null;
  const settingsVerifiedMatch = isVerified && settingsHashMatches(verifiedSettingsHash, expectedSettingsHash);

  const signatureSummary = isVerified
    ? "Verified in your browser"
    : isWithheld
      ? "Signed · private details withheld for vault owner"
      : isFailed
        ? `Not verified yet: ${proof.failureCode}`
        : "Not verified yet";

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

  if (proof?.grantId) {
    rows.push(["Grant", <span key="grant" className="mono">#{proof.grantId}</span>]);
  }
  if (proof?.sequence) {
    rows.push(["Check sequence", <span key="seq" className="mono">{proof.sequence}</span>]);
  }
  if (proof?.reporter) {
    rows.push(["Reporter", <AddressText key="rep" config={config} address={proof.reporter} />]);
  }
  if (proof?.operator) {
    rows.push(["Operator", <AddressText key="op" config={config} address={proof.operator} />]);
  }

  const eip712 = proof && "eip712" in proof ? proof.eip712 : undefined;
  const effectivePayloadHash = proof?.payloadHash ?? eip712?.computedPayloadHash;
  if (effectivePayloadHash) {
    rows.push([
      "Payload hash",
      <span key="ph" className="mono" title={effectivePayloadHash}>
        {shortAddress(effectivePayloadHash)}
      </span>,
    ]);
  }
  const displayedSettingsHash = proof?.settingsHash ?? reportSettingsHash;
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
              : "Not verified yet"}
        </span>
      </button>

      {settingsVerifiedMatch && (
        <span className="plan-settings-pill">
          <Icon name="check" />
          <span>Matches your signed settings</span>
        </span>
      )}

      {open && (
        <Modal title="Signed check proof" onClose={() => setOpen(false)}>
          <p className="muted">
            Every status line from this check is signed with EIP-712 and verified in your browser. Dollar totals always
            come straight from on-chain events.
          </p>
          <Kv rows={rows} />
        </Modal>
      )}
    </div>
  );
}
