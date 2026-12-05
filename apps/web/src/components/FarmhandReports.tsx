"use client";

import { useCallback, useId, useRef, useState } from "react";
import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import { detailsAccess } from "@/lib/auth/gated";
import { sessionMatchesPayload, type WalletSessionState } from "@/lib/auth/session";
import type { VaultState } from "@/lib/chainReads";
import { formatDuration, formatUtc } from "@/lib/format";
import { IndexerBadRequestError, IndexerChainMismatchError, REPORTS_PAGE_SIZE, type PageRequest } from "@/lib/reports/indexer";
import { decisionFor } from "@/lib/reports/presentation";
import type { ReportRow } from "@/lib/reports/stream";
import type { useReports } from "@/lib/reports/useReports";
import type { VerificationCode } from "@/lib/reports/verify";
import { tokenMeta } from "@/lib/tokens";
import { Icon } from "./icons";
import { Kv, Modal, PoliteStatus } from "./ui";
import { FieldLoading } from "./VaultGate";
import { WithheldDetailsNotice } from "./WithheldDetailsNotice";

const reasons: Record<VerificationCode, string> = {
  malformed: "invalid report format",
  "bad-signature": "invalid signature",
  "signer-mismatch": "signing key did not match",
  "payload-hash-mismatch": "payload does not match its signature",
  withheld: "details are private to the vault owner; sign in with the owner's wallet to see them",
  "payload-invalid": "payload does not match the report format",
  "payload-too-large": "payload is too large",
  "reporter-not-authorized": "reporter authorization is missing, changed, or revoked",
  "authorization-expired": "authorization expired before signing",
  "stale-nonce": "authorization counter is inconsistent",
  "sequence-not-increasing": "report sequence or time is out of order",
  "unsupported-chain": "report belongs to another network",
  "unknown-vault": "report belongs to another vault",
  "operator-mismatch": "report does not match the on-chain grant",
  "grant-revoked": "grant was revoked before this report",
  "clock-skew": "report is dated in the future",
  unavailable: "revocation time could not be read from chain",
};

const holdReasons: Record<string, string> = {
  "market-hours": "The market was closed.",
  "rate-limit": "The trade limit was reached.",
  "provider-hold": "The decision provider chose to hold.",
  "provider-error": "The decision provider could not complete its check.",
  "invalid-provider-answer": "The decision provider returned an invalid answer.",
};

export function reportId(row: ReportRow): string {
  return `farmhand-report-${row.record?.report.sequence ?? "unreadable"}`;
}

function summary(row: ReportRow, state: VaultState, config: ChainConfig) {
  const { result } = row;
  if (result.status === "failed") {
    if (result.code === "withheld") {
      return { title: "Signed check · private details", description: "" };
    }
    return { title: "Report could not be verified", description: "" };
  }
  const { payload } = result;
  if (payload.kind === "hold") {
    const { reasonCode, summary } = payload.value;
    return { title: "Farmhand held", description: holdReasons[reasonCode] ?? summary ?? `Check reported: ${reasonCode.replaceAll("-", " ")}.` };
  }
  if (payload.kind === "execution-context") return { title: "Farmhand’s execution note", description: "Signed context for the transaction above." };
  const { value } = payload;
  const symbol = (address: typeof value.assetIn) => tokenMeta(state, address, config).symbol;
  const buy = value.provider.answer.choice === "buy";
  const asset = symbol(buy ? value.assetOut : value.assetIn);
  const quote = symbol(buy ? value.assetIn : value.assetOut);
  return {
    title: buy ? `Decision to buy ${asset} with ${quote}` : `Decision to sell ${asset} for ${quote}`,
    description: `${value.simulation.ok ? "Farmhand reported a passing simulation." : "Farmhand reported a failed simulation."}${value.dryRun ? " Dry run." : ""}`,
  };
}

export function ReportEntry({ row, state, config, rows, onProof, walletSession, payloadSessionAddress, onSignIn }: {
  row: ReportRow; state: VaultState; config: ChainConfig; rows: readonly ReportRow[]; onProof: () => void;
  walletSession?: WalletSessionState; payloadSessionAddress?: Address | null; onSignIn?: () => void;
}) {
  const { record, result } = row;
  const sessionAllowed = sessionMatchesPayload(payloadSessionAddress, walletSession);
  if (!sessionAllowed && result.status !== "failed") {
    return (
      <div className="report-entry">
        <span className="report-mark report-mark-stale" aria-hidden="true">
          <Icon name="lock" />
        </span>
        <div className="report-description">
          <strong>Private report details</strong>
          <p>Updating report details for the current wallet session.</p>
        </div>
        <div className="report-actions">
          <span className="report-seal report-seal-stale">Session changed</span>
        </div>
      </div>
    );
  }
  const { title, description } = summary(row, state, config);
  const decision = decisionFor(row, rows);
  const isWithheld = result.status === "failed" && result.code === "withheld";
  const access = isWithheld ? (walletSession ? detailsAccess(true, walletSession) : "sign-in") : "visible";
  const seal = isWithheld
    ? "Signed · details private"
    : result.status === "failed" ? `Not verified: ${reasons[result.code]}`
    : result.status === "stale" ? "Stale" : "Verified by the Farmhand’s key";
  return (
    <div className="report-entry" id={result.status === "failed" ? undefined : reportId(row)}>
      <span className={`report-mark report-mark-${isWithheld ? "stale" : result.status}`} aria-hidden="true">
        <Icon name={isWithheld ? "lock" : result.status === "failed" ? "permit" : result.status === "stale" ? "clock" : "shield"} />
      </span>
      <div className="report-description">
        <strong>{title}</strong>
        {isWithheld && <WithheldDetailsNotice access={access} onSignIn={onSignIn} compact />}
        {description && <p>{description}</p>}
        {decision && <a className="text-link report-decision-link" href={`#${reportId(decision)}`}>Decision #{decision.record!.report.sequence}</a>}
        {record && result.status !== "failed" && (
          <p className="report-meta">
            #{record.report.sequence} · <time dateTime={formatUtc(BigInt(record.report.issuedAt))}>{formatUtc(BigInt(record.report.issuedAt)).replace("T", " ").replace("Z", " UTC")}</time>
            {result.status === "stale" && <> · Last checked {formatDuration(result.ageSeconds)} ago</>}
          </p>
        )}
        {row.gap !== undefined && <p className="report-meta">{row.gap.toString()} {row.gap === 1n ? "sequence number" : "sequence numbers"} missing before this report.</p>}
      </div>
      <div className="report-actions">
        <span className={`report-seal report-seal-${result.status}`}>{seal}</span>
        {record && <button className="text-link report-proof-link" type="button" onClick={onProof}>Show proof</button>}
      </div>
    </div>
  );
}

export function FarmhandReports({ query, rows, state, config, grant, onGrant, changePage, onProof, walletSession, payloadSessionAddress, onSignIn }: {
  query: ReturnType<typeof useReports>; rows: ReportRow[]; state: VaultState; config: ChainConfig;
  grant: bigint | undefined; onGrant?: (id: bigint) => void; changePage: (page?: PageRequest) => void; onProof: (row: ReportRow) => void;
  walletSession?: WalletSessionState; payloadSessionAddress?: Address | null; onSignIn?: () => void;
}) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const movePage = (page?: PageRequest) => {
    heading.current?.focus();
    changePage(page);
  };
  const data = query.data;
  const effectivePayloadSession = payloadSessionAddress ?? data?.sessionAddress;
  const sessionAllowed = sessionMatchesPayload(effectivePayloadSession, walletSession);
  const missing = sessionAllowed ? data?.missing : undefined;
  const visibleRows = sessionAllowed ? rows : [];
  const sorted = [...visibleRows].reverse().filter((row) => row.result.status === "failed" || row.result.payload.kind !== "execution-context");
  return (
    <section id="farmhand-reports" className="vault-ledger farmhand-report-slot" aria-labelledby={id}>
      <header className="vault-ledger-rail">
        <h2 id={id} ref={heading} tabIndex={-1}><Icon name="permit" /> Signed Farmhand reports</h2>
      </header>
      {!config.indexerUrl ? <p>Reports not connected</p> : grant === undefined ? <p>Reports appear after you grant a permit.</p> : (
        <>
          <div className="report-toolbar">
            <p>Farmhand claims. The on-chain ledger is the record of trades.</p>
            {onGrant ? (
              <label className="report-grant">
                Grant
                <select value={grant.toString()} onChange={(event) => onGrant(BigInt(event.target.value))}>
                  {state.grants.map((item) => <option key={item.id.toString()} value={item.id.toString()}>#{item.id.toString()}</option>)}
                </select>
              </label>
            ) : <span className="report-meta">Grant #{grant.toString()}</span>}
          </div>
          {!sessionAllowed ? <FieldLoading label="Updating reports for current wallet session" /> : query.isPending ? <FieldLoading label="Checking report signatures" /> : query.isError ? (
            <div className="report-controls" role="status">
              <p>{query.error instanceof IndexerChainMismatchError || query.error instanceof IndexerBadRequestError
                ? query.error.message : "Could not check reports. Try the indexer and chain reads again."}</p>
              <button type="button" className="btn btn-secondary" aria-disabled={query.isFetching}
                onClick={() => { if (!query.isFetching) void query.refetch(); }}>Retry reports</button>
            </div>
          ) : missing ? (
            <p>{missing === "unknown-vault" ? "The indexer has not listed this vault yet."
              : missing === "unknown-grant" ? "The indexer has not listed this grant yet."
              : "This Farmhand has not authorized a reporter yet."}</p>
          ) : (
            <>
              {sorted.length ? (
                <ul className="report-rows" role="list">
                  {sorted.map((row, index) => <li key={`${row.record?.signature ?? "invalid"}-${index}`}><ReportEntry
                    row={row} rows={visibleRows} state={state} config={config} onProof={() => onProof(row)}
                    walletSession={walletSession} payloadSessionAddress={effectivePayloadSession} onSignIn={onSignIn} /></li>)}
                </ul>
              ) : <p>{visibleRows.length ? "Execution notes appear beside matching on-chain events." : "No signed reports for this grant."}</p>}
              {data && !data.missing && (data.offset > 0 || data.nextOffset !== null) && (
                <nav aria-label="Report pages" className="report-controls">
                  {data.offset > 0 && <button type="button" className="btn btn-secondary" onClick={() => movePage({ offset: Math.max(0, data.offset - REPORTS_PAGE_SIZE), limit: Math.min(data.offset, REPORTS_PAGE_SIZE) })}>Older reports</button>}
                  {data.nextOffset !== null && <button type="button" className="btn btn-secondary" onClick={() => movePage({ offset: data.nextOffset! })}>Newer reports</button>}
                  {data.nextOffset !== null && <button type="button" className="btn btn-secondary" onClick={() => movePage()}>Latest reports</button>}
                </nav>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

export function ReportProofDialog({ row, onClose }: { row: ReportRow; onClose: () => void }) {
  const [copied, setCopied] = useState("");
  const copy = useCallback(async () => {
    try {
      const { status, proof } = row.result;
      const failure = row.result.status === "failed" ? { code: row.result.code } : {};
      await navigator.clipboard.writeText(JSON.stringify({ record: row.record, verification: { status, ...failure, ...proof } }, null, 2));
      setCopied("Proof JSON copied.");
    } catch {
      setCopied("Could not copy proof JSON.");
    }
  }, [row]);
  const { record, result } = row;
  if (!record) return null;
  const text = (value?: string) => <span className="mono break">{value ?? "Unavailable"}</span>;
  return (
    <Modal title="Signed report proof" onClose={onClose} footer={
      <button type="button" className="btn btn-primary" onClick={() => void copy()}><Icon name="copy" /> Copy proof as JSON</button>
    }>
      <p className="report-meta">Grant #{record.report.grantId} · Sequence #{record.report.sequence} · Chain {record.chainId}</p>
      <Kv rows={[
        ["Verification", result.status === "failed" ? reasons[result.code] : result.status === "stale" ? "Signature verified · report is stale" : "Verified by the Farmhand’s key"],
        ["Recovered reporter", text(result.proof.report?.signer)],
        ["Report digest", text(result.proof.report?.digest)],
        ["Signed payload hash", text(record.report.payloadHash)],
        ["Computed payload hash", text(result.proof.computedPayloadHash)],
      ]} />
      <details className="ws-record-details" open>
        <summary>Reporter authorization</summary>
        <Kv rows={[
          ["Vault", text(record.authorization.authorization.vault)],
          ["Operator in authorization", text(record.authorization.authorization.operator)],
          ["Recovered operator", text(result.proof.authorization?.signer)],
          ["Authorized reporter", text(record.authorization.authorization.reporter)],
          ["Authorization nonce", text(record.authorization.authorization.nonce)],
          ["Authorization expires", text(formatUtc(BigInt(record.authorization.authorization.expiresAt)))],
          ["Authorization digest", text(result.proof.authorization?.digest)],
          ["Current authorization digest", text(result.proof.currentAuthorization?.digest)],
        ]} />
      </details>
      <PoliteStatus>{copied}</PoliteStatus>
      {copied && <p className="report-meta">{copied}</p>}
    </Modal>
  );
}
