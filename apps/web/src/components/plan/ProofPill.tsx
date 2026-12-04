"use client";

import "@/styles/plan.css";
import { useState, type ReactNode } from "react";
import type { ChainConfig } from "@/config/chains";
import { shortAddress } from "@/lib/format";
import { Icon } from "../icons";
import { AddressText, Kv, Modal } from "../ui";
import type { ReportVerificationProof } from "./types";

export interface ProofPillProps {
  /** True only when browser EIP-712 verification succeeded. */
  verified: boolean;
  /** True ONLY when the signed report settingsHash equals the owner's signed settings hash. */
  settingsMatch?: boolean;
  /** Proof details displayed inside the disclosure dialog. */
  proof?: ReportVerificationProof | null;
  /** Optional chain config for block explorer links on reporter and operator addresses. */
  config?: ChainConfig;
  /** Plain signer name used in the pill label. Defaults to "your Farmhand". */
  signerLabel?: string;
  /** Opens the proof modal initially when true. */
  defaultOpen?: boolean;
  className?: string;
}

/**
 * Clickable signature proof pill backed by browser EIP-712 verification.
 * Renders the "Matches your signed settings" badge ONLY when settingsMatch is explicitly true.
 */
export function ProofPill({
  verified,
  settingsMatch = false,
  proof,
  config,
  signerLabel = "your Farmhand",
  defaultOpen = false,
  className = "",
}: ProofPillProps) {
  const [open, setOpen] = useState(defaultOpen);

  const rows: [ReactNode, ReactNode][] = [
    [
      "Signature",
      verified
        ? "Verified in your browser"
        : proof?.failureCode
          ? `Not verified: ${proof.failureCode}`
          : "Not verified",
    ],
    [
      "Signed settings",
      settingsMatch
        ? "Matches your signed settings"
        : proof?.settingsHash
          ? "Does not match current settings"
          : "No hosted settings bound",
    ],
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
  const effectivePayloadHash = proof?.payloadHash ?? proof?.eip712?.computedPayloadHash;
  if (effectivePayloadHash) {
    rows.push([
      "Payload hash",
      <span key="ph" className="mono" title={effectivePayloadHash}>
        {shortAddress(effectivePayloadHash)}
      </span>,
    ]);
  }
  if (proof?.settingsHash) {
    rows.push([
      "Settings hash",
      <span key="sh" className="mono" title={proof.settingsHash}>
        {shortAddress(proof.settingsHash)}
      </span>,
    ]);
  }
  if (proof?.eip712?.report?.digest) {
    rows.push([
      "Report digest",
      <span key="rd" className="mono" title={proof.eip712.report.digest}>
        {shortAddress(proof.eip712.report.digest)}
      </span>,
    ]);
  }

  return (
    <div className={`plan-proof-row${className ? ` ${className}` : ""}`}>
      <button
        type="button"
        className={`plan-proof-pill${verified ? "" : " is-unverified"}`}
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
      >
        <Icon name={verified ? "shield" : "alert"} />
        <span>{verified ? `Signed by ${signerLabel}` : "Signature not verified"}</span>
      </button>

      {settingsMatch === true && (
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
