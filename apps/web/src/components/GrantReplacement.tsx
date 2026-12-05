"use client";

import { useCallback, useId, useRef, useState } from "react";
import { isAddressEqual } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultAbi } from "@/abi";
import { art } from "@/art/manifest";
import { adapterInfo } from "@/lib/adapters";
import type { GrantView, VaultState } from "@/lib/chainReads";
import { errorMessage } from "@/lib/errors";
import { formatTokenAmount, formatUtc, parseAmount } from "@/lib/format";
import {
  fetchReplacementSnapshot, keepSamePermitTotal, matchingReplacementRoutes, parseReplacementExpiry,
  remainingPermitBudget, replacementBudgetText, replacementReviewError, replacementSnapshot, type ReplacementSnapshot,
} from "@/lib/grantReplacement";
import { useActivity } from "@/lib/hooks";
import { extractConfirmedGrants, nextStepAfter } from "@/lib/journey";
import {
  editPermitLimits, grantCreationRoutes, permitProtection, permitSentence, protectionText, readPermitLimits,
  replacementGrant, replacementPermitDiff, storedPermitSentence,
} from "@/lib/permit";
import { buildReplacementPreview, replacementCalls, type SetupPreview } from "@/lib/preview";
import { describeRevert } from "@/lib/revert";
import { amountText, tokenMeta } from "@/lib/tokens";
import { buildFloorSimulation, decodeFloorSimulation, validateGrant, type FloorResult } from "@/lib/vaultCalls";
import { OwnerTxDialog } from "./OwnerTxDialog";
import { PermitSideEditor } from "./PermitSideEditor";
import { PreviewView } from "./PreviewView";
import { FlowDoneScene } from "./SignedFlowState";
import { FieldLoading, ReadError, type VaultScope } from "./VaultGate";
import { FieldError, fieldErrorProps, Notice, PoliteStatus } from "./ui";

interface Review {
  snapshot: ReplacementSnapshot;
  preview: SetupPreview;
  after: string;
  before: string;
  expiry: bigint;
  runs: number;
  budgetText: string;
}

function ReviewedSentence({ text }: { text: string }) {
  const match = text.match(/^(.* until )(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC)\.$/);
  return match ? <>{match[1]}<span className="permit-review-date">{match[2]}</span>.</> : text;
}

export function GrantReplacement({ scope, state, grant, onClose }: {
  scope: VaultScope;
  state: VaultState;
  grant: GrantView;
  onClose: () => void;
}) {
  const { config, account } = scope;
  const vault = state.address;
  const client = usePublicClient({ chainId: config.id });
  const wagmi = useConfig();
  const activity = useActivity(config, vault);
  const input = tokenMeta(state, grant.tokenIn, config);
  const output = tokenMeta(state, grant.tokenOut, config);
  const [baseline] = useState(() => replacementSnapshot(state, grant));
  const unused = remainingPermitBudget(baseline.grant);
  const [limits, setLimits] = useState(() => editPermitLimits({
    ...baseline.grant,
    ...keepSamePermitTotal(baseline.grant, baseline.grant.maxAmountPerTrade),
  }, input.decimals ?? 0));
  const [expiry, setExpiry] = useState(() => formatUtc(baseline.grant.expiry).slice(0, 19));
  const [review, setReview] = useState<Review>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [error, setError] = useState<string>();
  const [needsReview, setNeedsReview] = useState(false);
  const submitted = useRef(false);
  const expiryId = useId();

  const original = baseline.grant;
  const routes = grantCreationRoutes(original, activity.data?.items ?? []);
  const draftLimits = readPermitLimits(limits, input.decimals);
  const sameTotal = draftLimits?.totalBudget === unused;
  const draftExpiry = parseReplacementExpiry(expiry);
  const expiryError = error && draftExpiry === undefined ? "Enter a valid UTC expiry." : undefined;
  const canSign = Boolean(scope.ownerActions && scope.vault && isAddressEqual(scope.vault, vault));
  const available = input.decimals !== undefined && routes !== undefined;
  const sentence = (grantLimits: NonNullable<typeof draftLimits>, until: bigint) => permitSentence({
    name: "Your agent", limits: grantLimits, input, output, expiry: until,
  });
  const applySameTotal = () => {
    const decimals = input.decimals;
    if (decimals === undefined || unused === 0n || submitted.current) return;
    setLimits((previous) => {
      const cap = parseAmount(previous.perTrade, decimals) ?? original.maxAmountPerTrade;
      const kept = keepSamePermitTotal(original, cap);
      return { ...previous, perTrade: formatTokenAmount(kept.maxAmountPerTrade, decimals), budget: formatTokenAmount(kept.totalBudget, decimals) };
    });
    setReview(undefined);
    setAcknowledged(false);
    setError(undefined);
  };

  const closeReview = useCallback(() => {
    if (submitted.current) {
      onClose();
      return;
    }
    setReview(undefined);
  }, [onClose]);

  const openReview = async () => {
    setError(undefined);
    if (reviewing || !routes || submitted.current) return;
    if (draftLimits === undefined || draftExpiry === undefined) {
      setError("Enter a valid budget, trade cap, rate limit and UTC expiry.");
      return;
    }
    if (!client) {
      setError("The network is unavailable. Try again to check the original grant.");
      return;
    }

    setReviewing(true);
    try {
      const snapshot = await fetchReplacementSnapshot(client, vault, original);
      const different = replacementReviewError(baseline, snapshot, false);
      if (different) {
        void scope.state.refetch();
        throw new Error(different);
      }
      const replacement = replacementGrant(original, draftLimits, draftExpiry, routes);
      const validation = validateGrant(replacement, {
        nowSeconds: snapshot.nowSeconds,
        allowedTokens: new Set([
          ...(snapshot.input?.allowed ? [original.tokenIn.toLowerCase()] : []),
          ...(snapshot.output?.allowed ? [original.tokenOut.toLowerCase()] : []),
        ]),
        enabledAdapters: new Set(snapshot.adapterEnabled ? [original.adapter.toLowerCase()] : []),
      });
      if (validation.length > 0) throw new Error(validation.join(" "));

      let floors: (FloorResult | { error: string })[] | undefined;
      if (account) {
        try {
          const simulation = buildFloorSimulation(replacementCalls(original.id, replacement), [replacement], snapshot.nextGrantId);
          const result = await client.call({ to: vault, account, data: simulation.data, blockNumber: snapshot.blockNumber });
          floors = result.data ? decodeFloorSimulation(result.data, simulation.floorOffset) : [{ error: "Empty RPC response." }];
        } catch (err) {
          floors = [{ error: describeRevert(err) }];
        }
      }
      const preview = buildReplacementPreview(original.id, replacement, {
        chainId: config.id,
        chainName: config.name,
        vault,
        nowSeconds: snapshot.nowSeconds,
        firstGrantId: snapshot.nextGrantId,
        existingGrants: state.grants,
        tokenMeta: (address) => {
          const { symbol, decimals } = tokenMeta(state, address, config);
          return { symbol, decimals };
        },
        feedLabel: () => undefined,
        adapterLabel: (address) => adapterInfo(config, address)?.label,
        existingTokenConfig: (address) => isAddressEqual(address, original.tokenIn) ? snapshot.input : snapshot.output,
        routesByHash: matchingReplacementRoutes(original, routes, config),
        floors,
      });
      setAcknowledged(false);
      setNeedsReview(false);
      setReview({
        snapshot,
        preview,
        ...replacementPermitDiff(snapshot.grant, replacement, state, config),
        expiry: replacement.expiry,
        runs: replacement.maxExecutionsPerWindow,
        budgetText: replacementBudgetText(snapshot.grant, replacement.totalBudget, input),
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setReviewing(false);
    }
  };

  const send = async () => {
    if (!review || !client || !account || !canSign || !acknowledged || needsReview) {
      throw new Error("Open a fresh review with the vault owner's wallet before signing.");
    }
    const live = await fetchReplacementSnapshot(client, vault, original);
    const different = replacementReviewError(review.snapshot, live, true);
    if (different || review.expiry <= live.nowSeconds) {
      setNeedsReview(true);
      void scope.state.refetch();
      throw new Error(different ?? "The replacement expiry has passed. Rebuild the preview.");
    }
    return writeContract(wagmi, {
      chainId: config.id,
      account,
      address: vault,
      abi: frogVaultAbi,
      functionName: "multicall",
      args: [review.preview.calls.map(({ data }) => data)],
    });
  };

  return (
    <section className="permit-slip" aria-labelledby="replace-grant-heading">
      <div className="permit-slip-head">
        <div>
          <h2 id="replace-grant-heading">Change limits for grant #{original.id.toString()}</h2>
          <p>Replace this permission in one transaction with the same agent, adapter, tokens and routes.</p>
        </div>
        <button type="button" className="btn btn-secondary btn-small" onClick={onClose}>Close</button>
      </div>
      <div className="permit-summary">
        <p>{storedPermitSentence("The operator", original, state, config)}</p>
        <p>{amountText(original.spent, input)} spent · {amountText(unused, input)} left · {original.remaining.toString()} trades left this window</p>
      </div>
      {activity.isPending && <FieldLoading label="Finding the original routes" />}
      {activity.isError && <ReadError title="Could not check the original routes" retrying={activity.isFetching} onRetry={() => void activity.refetch()}>{errorMessage(activity.error)}</ReadError>}
      {!activity.isPending && !activity.isError && !routes && (
        <Notice kind="warning">The grant’s creation event is outside the available activity history or did not match this grant. Its full route set is required to replace it.</Notice>
      )}
      {input.decimals === undefined && <Notice kind="warning">The input token’s decimal places could not be read.</Notice>}
      {available && (
        <div className="stack">
          <PermitSideEditor
            sideKey="buy"
            from={input.symbol}
            side={limits}
            allowDisable={false}
            decimals={input.decimals}
            validate={Boolean(error)}
            onChange={(change) => setLimits((previous) => {
              const next = { ...previous };
              change(next);
              return next;
            })}
          />
          <div className="permit-budget-helper">
            <button type="button" className="btn btn-secondary btn-small" disabled={unused === 0n || sameTotal} onClick={applySameTotal}>
              Keep the same total
            </button>
            <small className="muted">{amountText(unused, input)} left from the original budget. The trade cap is limited to this amount.</small>
          </div>
          <label className="field">
            <span>Expiry UTC</span>
            <input {...fieldErrorProps(expiryId, expiryError)} type="datetime-local" step={1} value={expiry} onChange={(event) => setExpiry(event.target.value)} />
            <FieldError id={expiryId} message={expiryError} />
            <small>Enter the date and time in UTC.</small>
          </label>
          {draftLimits && draftExpiry !== undefined && <p className="permit-summary">{sentence(draftLimits, draftExpiry)}</p>}
          {error && <Notice kind="danger">{error}</Notice>}
          <PoliteStatus>{reviewing ? "Checking the original grant and building the exact review." : ""}</PoliteStatus>
          <div className="actions">
            <button type="button" className="btn btn-primary" onClick={() => void openReview()} aria-disabled={reviewing}>
              {reviewing ? "Checking the grant…" : "Review new limits"}
            </button>
          </div>
        </div>
      )}
      {review && (
        <OwnerTxDialog
          title="Review change to grant limits"
          receiptTitle="Replacement transaction"
          rows={[
            ["Price protection", protectionText(permitProtection(review.snapshot.input, review.snapshot.output))],
          ]}
          reviewSummary={(locked) => (
            <section className="permit-summary" aria-label="Before and after">
              <p><strong>Replaces #{original.id.toString()} with #{review.snapshot.nextGrantId.toString()}</strong></p>
              <p><strong>Before</strong><br /><ReviewedSentence text={review.before} /></p>
              <p className="muted">{amountText(review.snapshot.grant.spent, input)} spent · {review.snapshot.grant.remaining.toString()} trades left this window</p>
              <p><strong>After</strong><br /><ReviewedSentence text={review.after} /></p>
              <p>{review.budgetText}</p>
              <button type="button" className="btn btn-secondary btn-small" onClick={applySameTotal} disabled={locked || unused === 0n || sameTotal}>
                Keep the same total
              </button>
            </section>
          )}
          config={config}
          account={account}
          vault={vault}
          tokens={state.tokens}
          to={vault}
          data={review.preview.data}
          canSign={canSign}
          signReady={acknowledged && !needsReview}
          keepOpenWhileBusy
          showRawCalldata={false}
          seal="granted"
          artwork={art.contractScrollSeal}
          send={send}
          onClose={closeReview}
          onCheckAgain={() => void scope.state.refetch()}
          unconfirmedFallback={nextStepAfter("change-limits", vault).primary}
          onSubmitted={(outcome) => {
            submitted.current = true;
            if (outcome.kind === "confirmed") void scope.state.refetch();
          }}
          renderConfirmed={(outcome) => {
            const links = nextStepAfter("change-limits", vault);
            const created = extractConfirmedGrants(outcome.receipt, vault)[0];
            const newId = created?.grantId ?? review.snapshot.nextGrantId;
            return (
              <FlowDoneScene
                config={config}
                hash={outcome.hash}
                eyebrow="Limits updated on-chain"
                title={`Grant #${newId.toString()} is live`}
                artwork={art.contractScrollSeal}
                summary={
                  <p>
                    Retired grant <strong>#{original.id.toString()}</strong> and sealed grant{" "}
                    <strong>#{newId.toString()}</strong>: {review.after}
                  </p>
                }
                details={<p className="small muted">{review.budgetText}</p>}
                primary={links.primary}
                secondary={links.secondary}
                onNavigate={closeReview}
              />
            );
          }}
        >
          <Notice kind="warning">
            The first trade on the new grant opens a window for up to {review.runs} trades.
            The app checks usage again before opening the wallet. A trade may still confirm before the replacement.
            Submit one replacement at a time. Concurrent replacements can create two active grants.
          </Notice>
          <details className="permit-layer" open>
            <summary>Show exactly what I&apos;m signing</summary>
            <div className="permit-layer-body"><PreviewView preview={review.preview} /></div>
          </details>
          <label className="flow-check">
            <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
            <span>I reviewed the revocation, the new grant and the fresh budget and rate window.</span>
          </label>
          {needsReview && <Notice kind="warning">Go back and build a fresh review before signing.</Notice>}
        </OwnerTxDialog>
      )}
    </section>
  );
}
