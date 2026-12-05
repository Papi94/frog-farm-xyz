"use client";

import { useCallback, useId, useRef, useState } from "react";
import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import { detailsAccess } from "@/lib/auth/gated";
import { sessionMatchesPayload, type WalletSessionState } from "@/lib/auth/session";
import type { VaultState } from "@/lib/chainReads";
import { formatDuration, formatUtc } from "@/lib/format";
import { IndexerBadRequestError, IndexerChainMismatchError, REPORTS_PAGE_SIZE, type PageRequest } from "@/lib/reports/indexer";
import { catalogName, renderCatalogReason } from "@/lib/reports/catalog";
import { renderPlanCatalogLine } from "./plan/catalogAdapter";
import { decisionFor } from "@/lib/reports/presentation";
import { recordRequests, type ReportRow } from "@/lib/reports/stream";
import type { useReports } from "@/lib/reports/useReports";
import { typedMessage, type VerificationCode } from "@/lib/reports/verify";
import { tokenMeta } from "@/lib/tokens";
import { Icon } from "./icons";
import { permitHref } from "./GrantPermit";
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

/**
 * A hold report's sentence, always from the catalog. A v2 report carries its rendered catalog reason. A v1 report
 * carries only a code: a runner check renders as the catalog's runner-check line with the check's catalog name, and
 * anything else as the catalog fallback. Never the agent's free text and never a raw code.
 */
export function holdSentence(value: { schemaVersion: string; reasonCode: string; summary?: string }): string {
  if (value.schemaVersion === "2" && value.summary) return value.summary;
  return renderCatalogReason({ code: "runner-check", fields: [{ key: "check", kind: "name", value: value.reasonCode }] }, "");
}

/** The agent that signed a report, by name: a Farmhand's name, "Your agent", or "Farmhand" for old reports. */
export function reportAgentName(row: ReportRow): string {
  const { result } = row;
  if (result.status === "failed" || result.payload.kind === "execution-context") return "Farmhand";
  const { value } = result.payload;
  if (value.schemaVersion !== "2") return "Farmhand";
  if (value.provider.name === "external") return "Your agent";
  return catalogName(value.strategy.name) ?? "Farmhand";
}

/** A report that only held, with its reason code, or undefined for anything else. */
function holdKey(row: ReportRow): string | undefined {
  const { result } = row;
  if (result.status === "failed" || result.payload.kind !== "hold" || row.gap !== undefined) return undefined;
  const { value } = result.payload;
  const strategy = value.schemaVersion === "2" ? value.strategy.name : "";
  return `${strategy}:${value.reasonCode}`;
}

export type ReportListItem =
  | { kind: "single"; row: ReportRow }
  | { kind: "held-run"; rows: ReportRow[]; agent: string; since: string };

/**
 * Groups each run of back-to-back hold reports with the same reason into one item, so a long quiet stretch
 * reads as one row and the trades around it stay visible. Rows are newest first; a run's `since` is its
 * oldest report's signing time.
 */
export function groupHeldRuns(rows: readonly ReportRow[], minRun = 2): ReportListItem[] {
  const items: ReportListItem[] = [];
  let i = 0;
  while (i < rows.length) {
    const key = holdKey(rows[i]);
    let j = i + 1;
    if (key !== undefined) while (j < rows.length && holdKey(rows[j]) === key) j++;
    const run = rows.slice(i, j);
    const oldest = run[run.length - 1].record;
    if (key !== undefined && run.length >= minRun && oldest) {
      items.push({ kind: "held-run", rows: run, agent: reportAgentName(run[0]), since: oldest.report.issuedAt });
    } else {
      for (const row of run) items.push({ kind: "single", row });
    }
    i = j;
  }
  return items;
}

export function reportId(row: ReportRow): string {
  return `farmhand-report-${row.record?.report.sequence ?? "unreadable"}`;
}

function summary(row: ReportRow, state: VaultState, config: ChainConfig) {
  const agent = reportAgentName(row);
  const { result } = row;
  if (result.status === "failed") {
    if (result.code === "withheld") {
      return { title: "Signed check · private details", description: "" };
    }
    return { title: "Report could not be verified", description: "" };
  }
  const { payload } = result;
  if (payload.kind === "hold") {
    const waited = payload.value.schemaVersion === "2" && (payload.value.state === "waiting" || payload.value.state === "paused");
    return {
      title: renderPlanCatalogLine(waited ? "plan-activity-agent-waited" : "plan-activity-agent-held", [{ key: "agent", kind: "name", value: agent }]),
      description: holdSentence(payload.value),
    };
  }
  if (payload.kind === "execution-context") return { title: `${agent}’s trade note`, description: "Signed details for the transaction above." };
  const { value } = payload;
  const symbol = (address: typeof value.assetIn) => tokenMeta(state, address, config).symbol;
  const buy = value.provider.answer.choice === "buy";
  const asset = symbol(buy ? value.assetOut : value.assetIn);
  const quote = symbol(buy ? value.assetIn : value.assetOut);
  return {
    title: buy ? `Decision to buy ${asset} with ${quote}` : `Decision to sell ${asset} for ${quote}`,
    description: `${value.simulation.ok ? `${agent} tested the trade first and it passed.` : `${agent} tested the trade first and it failed.`}${value.dryRun ? " Practice only." : ""}`,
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
    : result.status === "stale" ? "Stale" : `Signed by ${reportAgentName(row)}`;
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

/** One row for a run of identical holds; the signed reports behind it open on demand. */
function HeldRun({ item, rows, state, config, onProof, walletSession, payloadSessionAddress, onSignIn }: {
  item: Extract<ReportListItem, { kind: "held-run" }>; rows: readonly ReportRow[]; state: VaultState; config: ChainConfig;
  onProof: (row: ReportRow) => void; walletSession?: WalletSessionState; payloadSessionAddress?: Address | null; onSignIn?: () => void;
}) {
  const latest = item.rows[0];
  const latestText = summary(latest, state, config).description;
  const title = renderPlanCatalogLine("plan-activity-agent-held-run", [
    { key: "agent", kind: "name", value: item.agent },
    { key: "count", kind: "count", value: String(item.rows.length) },
    { key: "since", kind: "time", value: item.since },
  ]);
  return (
    <div className="report-entry" data-held-run={item.rows.length}>
      <span className="report-mark report-mark-verified" aria-hidden="true"><Icon name="clock" /></span>
      <div className="report-description">
        <strong>{title}</strong>
        {latestText && <p>{latestText}</p>}
        <details>
          <summary className="small muted">Show all {item.rows.length} signed reports</summary>
          <ul className="report-rows" role="list">
            {item.rows.map((row, index) => <li key={`${row.record?.signature ?? "invalid"}-${index}`}><ReportEntry
              row={row} rows={rows} state={state} config={config} onProof={() => onProof(row)}
              walletSession={walletSession} payloadSessionAddress={payloadSessionAddress} onSignIn={onSignIn} /></li>)}
          </ul>
        </details>
      </div>
      <div className="report-actions">
        <span className="report-seal report-seal-verified">Signed by {item.agent}</span>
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
        <h2 id={id} ref={heading} tabIndex={-1}><Icon name="permit" /> Signed reports</h2>
      </header>
      {!config.indexerUrl ? <p>Reports not connected</p> : grant === undefined ? <p>Reports appear after you sign an agent&apos;s limits.</p> : (
        <>
          <div className="report-toolbar">
            <p>{renderPlanCatalogLine("plan-activity-reports-note")}</p>
            {onGrant ? (
              <label className="report-grant">
                Limits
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
                  {groupHeldRuns(sorted).map((item, index) => item.kind === "single" ? (
                    <li key={`${item.row.record?.signature ?? "invalid"}-${index}`}><ReportEntry
                      row={item.row} rows={visibleRows} state={state} config={config} onProof={() => onProof(item.row)}
                      walletSession={walletSession} payloadSessionAddress={effectivePayloadSession} onSignIn={onSignIn} /></li>
                  ) : (
                    <li key={`run-${item.rows[0].record?.signature ?? index}`}>
                      <HeldRun item={item} rows={visibleRows} state={state} config={config} onProof={onProof}
                        walletSession={walletSession} payloadSessionAddress={effectivePayloadSession} onSignIn={onSignIn} />
                    </li>
                  ))}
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

/** The EIP-712 domain and primary type of both signatures in a record, as the verifier rebuilds them. */
export function proofTypedData(record: NonNullable<ReportRow["record"]>) {
  const { request, coveredBy } = recordRequests(record);
  const report = typedMessage(request);
  const authorization = typedMessage(coveredBy);
  return {
    report: { domain: report.domain, primaryType: report.primaryType },
    authorization: { domain: authorization.domain, primaryType: authorization.primaryType },
  };
}

export function ReportProofDialog({ row, onClose }: { row: ReportRow; onClose: () => void }) {
  const [copied, setCopied] = useState("");
  const copy = useCallback(async () => {
    try {
      const { status, proof } = row.result;
      const failure = row.result.status === "failed" ? { code: row.result.code } : {};
      const eip712 = row.record ? proofTypedData(row.record) : undefined;
      await navigator.clipboard.writeText(JSON.stringify(
        { record: row.record, eip712, verification: { status, ...failure, ...proof } },
        (_key, value) => (typeof value === "bigint" ? value.toString() : value),
        2,
      ));
      setCopied("Proof JSON copied.");
    } catch {
      setCopied("Could not copy proof JSON.");
    }
  }, [row]);
  const { record, result } = row;
  if (!record) return null;
  const text = (value?: string) => <span className="mono break">{value ?? "Unavailable"}</span>;
  const { request, coveredBy } = recordRequests(record);
  const reportTyped = typedMessage(request);
  const authTyped = typedMessage(coveredBy);
  const domainText = (typed: typeof reportTyped | typeof authTyped) =>
    text(`${typed.domain.name} · version ${typed.domain.version} · chainId ${typed.domain.chainId} · verifyingContract ${typed.domain.verifyingContract}`);
  return (
    <Modal title="Signed report proof" onClose={onClose} footer={
      <button type="button" className="btn btn-primary" onClick={() => void copy()}><Icon name="copy" /> Copy proof as JSON</button>
    }>
      <p className="report-meta">Grant #{record.report.grantId} · Sequence #{record.report.sequence} · Chain {record.chainId}</p>
      <Kv rows={[
        ["Verification", result.status === "failed" ? reasons[result.code] : result.status === "stale" ? "Signature verified · report is stale" : `Signed by ${reportAgentName(row)}`],
        ["What this proves", "Who wrote the report, not that it is true. The chain is the record."],
        ["EIP-712 domain", domainText(reportTyped)],
        ["Primary type", text(reportTyped.primaryType)],
        ["Recovered reporter", text(result.proof.report?.signer)],
        ["Report digest", text(result.proof.report?.digest)],
        ["Signed payload hash", text(record.report.payloadHash)],
        ["Computed payload hash", text(result.proof.computedPayloadHash)],
      ]} />
      <details className="ws-record-details" open>
        <summary>Reporter authorization</summary>
        <p className="report-meta">
          Signed off-chain by the operator named in grant #{record.authorization.authorization.grantId} on-chain.{" "}
          <a className="text-link" href={permitHref(record.report.vault as Address, BigInt(record.authorization.authorization.grantId))}>
            See the grant
          </a>
        </p>
        <Kv rows={[
          ["EIP-712 domain", domainText(authTyped)],
          ["Primary type", text(authTyped.primaryType)],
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
