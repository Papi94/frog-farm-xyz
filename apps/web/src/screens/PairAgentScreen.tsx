"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isAddress, parseUnits, type Address, type Hex } from "viem";
import { useConfig, usePublicClient, useSwitchChain } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";
import { art } from "@/art/manifest";
import { AgentsSubnav } from "@/components/AgentsSubnav";
import {
  BYO_NO_LIABILITY_NOTICE,
  BYO_WORST_CASE_LINE,
  ByoBadge,
  TightenLimitsForm,
  describeBlockCode,
  extractFragmentInput,
  formatByoGrantDetails,
  isWalletRejectionError,
  renderProposalReasonView,
  riskStatusKind,
  type ByoAssetSummary,
} from "@/components/byo";
import { useFarm, useFarmVaults, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { FlowDoneScene, FlowInFlightCard, FlowRevertedCard, FlowUnconfirmedCard } from "@/components/SignedFlowState";
import {
  AddressText,
  Kv,
  MetricTile,
  MetricTileGrid,
  Notice,
  PageHeading,
  PlanPath,
  Status,
  WalletPreview,
} from "@/components/ui";
import { FieldLoading } from "@/components/VaultGate";
import type { ChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { ByoError, decodeFragment, type GrantFields } from "@/lib/byo/bundle";
import { reviewPairingFragment, type GrantTightening, type ReviewContext } from "@/lib/byo/proposal";
import { pinnedDeployment, type BlockCode, type Risk } from "@/lib/byo/risk";
import { checkLinkTime, verifyPairingBundle, type VerifiedPairing } from "@/lib/byo/verify";
import { deriveVaultHostedFarmhand } from "@/lib/currentSettingsState";
import { byoChainAvailability } from "@/lib/farmhandRoster";
import { shortAddress } from "@/lib/format";
import { useTx, useVaultState } from "@/lib/hooks";
import { txFlowPhase, txHashOf } from "@/lib/journey";
import { estimateNetworkFee } from "@/lib/networkFee";
import { same } from "@/lib/reports/envelopes";
import type { TxState } from "@/lib/tx";

export type PairReviewState =
  | { kind: "empty" }
  | { kind: "blocked"; code: BlockCode; pairing?: VerifiedPairing }
  | {
      kind: "preview-only";
      pairing: VerifiedPairing;
      reason: "connect-wallet" | "switch-network" | "no-initial-grant";
      notice: string;
      assets?: ByoAssetSummary;
      proposedGrant?: GrantFields;
      nowSeconds: bigint;
    }
  | {
      kind: "ready";
      pairing: VerifiedPairing;
      risk: Risk;
      transaction: { chainId: number; account: Address; to: Address; data: Hex; value: 0n };
      proposedGrant: GrantFields;
      effectiveGrant: GrantFields;
      assets: ByoAssetSummary;
      replacingGrantIds: readonly bigint[];
      activePlanLabel?: string;
      tightened?: GrantTightening;
      nowSeconds: bigint;
    };

export interface PairAgentViewProps {
  config: ChainConfig;
  account?: Address;
  canSign: boolean;
  fragmentInput: string;
  onFragmentSubmit: (raw: string) => void;
  loading: boolean;
  review: PairReviewState;
  estimatedFeeLabel?: string;
  gasFeeEstimateLabel?: string;
  txState: TxState;
  txCancelled: boolean;
  onApplyTightening: (limits: GrantTightening | undefined) => void;
  onSign: () => void;
  onResetTx?: () => void;
  gasAmount: string;
  onGasAmountChange: (value: string) => void;
  gasTxState: TxState;
  gasTxCancelled: boolean;
  onSendGas: () => void;
  onRetry?: () => void;
  onSwitchNetwork?: (chainId: number) => void;
  /** Allows tests or story views to start with the optional gas card expanded. */
  defaultShowGas?: boolean;
}

function resolveAssetsFromManifest(chainId: number, grant: GrantFields): ByoAssetSummary | undefined {
  const deployment = pinnedDeployment(chainId);
  if (!deployment) return undefined;
  const entries = Object.entries(deployment.tokens);
  const input = entries.find(([, token]) => same(token.address, grant.tokenIn));
  const output = entries.find(([, token]) => same(token.address, grant.tokenOut));
  const adapter = deployment.adapters.find((item) => same(item.address, grant.adapter));
  if (!input || !output || !adapter) return undefined;
  return {
    input: { symbol: input[0], decimals: input[1].decimals },
    output: { symbol: output[0], decimals: output[1].decimals },
    adapter: { name: adapter.name, address: adapter.address },
  };
}

function gasPresetsFor(symbol: string): readonly string[] {
  return symbol === "HBAR" ? ["1", "2.5", "5"] : ["0.005", "0.01", "0.02"];
}

function FingerprintPlaque({
  pairing,
  config,
}: {
  pairing: VerifiedPairing;
  config: ChainConfig;
}) {
  return (
    <section className="hire-step-block byo-fingerprint-card" aria-label="Match the 4-word agent code">
      <div className="byo-step-head">
        <span className="byo-step-num" aria-hidden="true">1</span>
        <div className="byo-step-copy">
          <h3>Match the 4-word code</h3>
          <p className="small muted">
            Confirm these four words and the last six characters match what your agent printed in your terminal.
          </p>
        </div>
      </div>

      <div className="byo-fingerprint-display" aria-label={`Agent fingerprint ${pairing.fingerprint.display}`}>
        <div className="byo-word-row">
          {pairing.fingerprint.words.map((word, index) => (
            <span key={`${word}-${index}`} className="byo-word-chip">
              {word}
            </span>
          ))}
          <span className="byo-word-sep" aria-hidden="true">·</span>
          <code className="byo-suffix-chip">{pairing.fingerprint.operatorSuffix}</code>
        </div>
        <p className="small muted mono">{pairing.fingerprint.display}</p>
      </div>

      <Kv
        rows={[
          ["Vault", <AddressText key="v" config={config} address={pairing.pairing.vault} full />],
          ["Agent operator wallet", <AddressText key="op" config={config} address={pairing.pairing.operator} full />],
          ["Agent reporter wallet", <AddressText key="rep" config={config} address={pairing.pairing.reporter} full />],
        ]}
      />
    </section>
  );
}

function OptionalGasCard({
  config,
  operator,
  canSign,
  gasAmount,
  onGasAmountChange,
  gasFeeEstimateLabel,
  gasTxState,
  gasTxCancelled,
  onSendGas,
}: {
  config: ChainConfig;
  operator: Address;
  canSign: boolean;
  gasAmount: string;
  onGasAmountChange: (value: string) => void;
  gasFeeEstimateLabel?: string;
  gasTxState: TxState;
  gasTxCancelled: boolean;
  onSendGas: () => void;
}) {
  const presets = gasPresetsFor(config.nativeSymbol);
  const parsedAmount = (() => {
    const trimmed = gasAmount.trim();
    if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
    try {
      const value = parseUnits(trimmed, config.chain.nativeCurrency.decimals);
      return value > 0n ? value : undefined;
    } catch {
      return undefined;
    }
  })();

  const gasBusy = gasTxState.status === "signing" || gasTxState.status === "pending";
  const gasConfirmed = gasTxState.status === "confirmed";

  return (
    <section className="barn-hero-card byo-gas-card" aria-label="Optional gas transfer to your agent">
      <header className="barn-hero-rail">
        <div>
          <span className="barn-kicker">
            <Icon name="wallet" /> OPTIONAL STEP
          </span>
          <h2>Send gas to your agent</h2>
        </div>
        <span className="badge">Plain {config.nativeSymbol} transfer</span>
      </header>

      <div className="byo-section-body">
        <p className="small muted">
          Your agent operator wallet needs a small amount of {config.nativeSymbol} to submit swap transactions. It never holds vault funds and cannot withdraw from your vault.
        </p>

        {gasConfirmed ? (
          <Notice kind="success">
            <strong>Sent {gasAmount} {config.nativeSymbol} to your agent wallet.</strong>{" "}
            <span className="mono">{shortAddress(operator)}</span> now has gas for swaps.
          </Notice>
        ) : (
          <>
            <div className="byo-gas-controls">
              <div className="actions" role="group" aria-label="Quick gas amounts">
                {presets.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`game-btn game-btn-sm ${gasAmount === preset ? "game-btn-gold" : "game-btn-parchment"}`}
                    disabled={gasBusy}
                    onClick={() => onGasAmountChange(preset)}
                  >
                    {preset} {config.nativeSymbol}
                  </button>
                ))}
              </div>
              <label className="field byo-gas-input">
                <span>Amount · {config.nativeSymbol}</span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="input mono"
                  value={gasAmount}
                  disabled={gasBusy}
                  onChange={(e) => onGasAmountChange(e.target.value)}
                />
              </label>
            </div>

            <WalletPreview
              heading="Before MetaMask opens"
              whatThisDoes={`Sends ${gasAmount || "0"} ${config.nativeSymbol} from your wallet to your agent operator wallet for swap gas.`}
              targetAddress={operator}
              targetLabel="your agent operator wallet"
              fundsMoved={
                parsedAmount
                  ? [
                      {
                        symbol: config.nativeSymbol,
                        before: "Your wallet",
                        after: shortAddress(operator),
                        delta: `-${gasAmount} ${config.nativeSymbol}`,
                      },
                    ]
                  : undefined
              }
              fundsMovedSummary="Enter an amount above zero"
              estimatedFeeLabel={gasFeeEstimateLabel}
              chainName={config.name}
              cancelled={gasTxCancelled}
            />

            {gasTxState.status === "failed" && !gasTxCancelled && (
              <Notice kind="danger">{gasTxState.error}</Notice>
            )}

            <div className="actions">
              <button
                type="button"
                className="game-btn game-btn-wood"
                disabled={!canSign || !parsedAmount || gasBusy}
                onClick={onSendGas}
              >
                <Icon name="wallet" />{" "}
                {gasBusy ? "Sending gas…" : `Send ${gasAmount || "0"} ${config.nativeSymbol} to your agent`}
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

/**
 * Pure, props-driven BYO pairing review screen.
 * All bundle decoding, EIP-712 verification, risk classification, and calldata generation come strictly from lib/byo.
 */
export function PairAgentView({
  config,
  account,
  canSign,
  fragmentInput,
  onFragmentSubmit,
  loading,
  review,
  estimatedFeeLabel,
  gasFeeEstimateLabel,
  txState,
  txCancelled,
  onApplyTightening,
  onSign,
  onResetTx,
  gasAmount,
  onGasAmountChange,
  gasTxState,
  gasTxCancelled,
  onSendGas,
  onRetry,
  onSwitchNetwork,
  defaultShowGas = false,
}: PairAgentViewProps) {
  const [pasteText, setPasteText] = useState(fragmentInput);
  const [matchedFingerprint, setMatchedFingerprint] = useState(false);
  const [confirmedReplace, setConfirmedReplace] = useState(false);
  const [dangerInput, setDangerInput] = useState("");
  const [tightenOpen, setTightenOpen] = useState(false);
  const [showGasOptional, setShowGasOptional] = useState(defaultShowGas);

  const phase = txFlowPhase(txState);
  const txHash = txHashOf(txState);
  const byo = byoChainAvailability(config.id, config.name);

  const handlePasteSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    onFragmentSubmit(pasteText);
  };

  const renderPasteForm = (compact = false) => (
    <form className={`byo-paste-form${compact ? " byo-paste-form--compact" : ""}`} onSubmit={handlePasteSubmit}>
      <label className="field">
        <span>{compact ? "Paste a different pairing link" : "Pairing link from your agent"}</span>
        <textarea
          className="input mono byo-link-textarea"
          rows={compact ? 2 : 3}
          placeholder="https://frogfarm.xyz/agents/pair/#..."
          value={pasteText}
          onChange={(e) => setPasteText(e.target.value)}
        />
        <small className="muted">
          The link fragment stays in your browser and never reaches any server.
        </small>
      </label>
      <div className="actions">
        <button type="submit" className="game-btn game-btn-gold game-btn-sm" disabled={!pasteText.trim()}>
          <Icon name="shield" /> Verify pairing link
        </button>
        <Link className="text-link small" href="/farmhands">
          Back to Farmhands <Icon name="arrow" />
        </Link>
      </div>
    </form>
  );

  return (
    <div className="fh-page-stack byo-screen">
      <PageHeading
        eyebrow="Bring your own agent"
        title="Pair your agent"
        description="Check the 4-word code, review your trading limits and ending rule, tighten any limit downward, and approve in one owner transaction."
        actions={
          <Link className="game-btn game-btn-parchment game-btn-sm" href="/inbox">
            <Icon name="journal" /> Agent requests
          </Link>
        }
      />

      {config.routeUnavailable && <Notice kind="warning">{config.routeUnavailable}</Notice>}

      {loading ? (
        <section className="barn-hero-card">
          <div className="byo-section-body">
            <FieldLoading label="Verifying pairing link and reading vault state" />
          </div>
        </section>
      ) : review.kind === "empty" && !byo.canPair ? (
        <section className="barn-hero-card" data-byo-state="not-deployed">
          <header className="barn-hero-rail">
            <ByoBadge showArt compact />
            <Status label={byo.badgeLabel} kind={byo.badgeKind} />
          </header>
          <div className="byo-section-body">
            <Notice kind="info">
              <strong>{byo.badgeLabel} on {config.name}.</strong> {byo.detail}
            </Notice>
            <div className="actions">
              {onSwitchNetwork && (
                <button
                  type="button"
                  className="game-btn game-btn-gold game-btn-sm"
                  onClick={() => onSwitchNetwork(296)}
                >
                  Use Hedera testnet
                </button>
              )}
              <Link className="game-btn game-btn-wood game-btn-sm" href="/agents/templates">
                <Icon name="book" /> Starter templates
              </Link>
            </div>
          </div>
        </section>
      ) : review.kind === "empty" ? (
        <section className="barn-hero-card" data-byo-state="empty">
          <header className="barn-hero-rail">
            <ByoBadge showArt compact />
            <span className="badge">{config.name}</span>
          </header>
          <div className="byo-section-body">
            <p className="small">
              Run <code className="mono">frogfarm-agent propose permission</code> from your own agent and open the link it prints, or paste the link below.
            </p>
            {renderPasteForm(false)}
            <Notice kind="info">
              <strong>Normal owner transaction only.</strong> Frog Farm never asks you to sign an off-chain message to link an agent.
            </Notice>
          </div>
        </section>
      ) : review.kind === "blocked" ? (
        (() => {
          const info = describeBlockCode(review.code);
          return (
            <section
              className="barn-hero-card byo-blocked-card"
              data-byo-state={info.isTampered ? "tampered" : "blocked"}
              data-block-code={review.code}
            >
              <header className="barn-hero-rail">
                <ByoBadge showArt compact />
                <Status label="Blocked" kind="danger" />
              </header>
              <div className="byo-section-body">
                <Notice kind="danger">
                  <strong>{info.heading}</strong> {info.detail}
                </Notice>

                <div className="actions">
                  {review.code === "owner-mismatch" && (
                    <Link className="game-btn game-btn-wood game-btn-sm" href="/connect">
                      <Icon name="wallet" /> Connect owner wallet
                    </Link>
                  )}
                  {review.code === "chain-mismatch" && onSwitchNetwork && (
                    <button
                      type="button"
                      className="game-btn game-btn-wood game-btn-sm"
                      onClick={() => onSwitchNetwork(296)}
                    >
                      Use Hedera testnet
                    </button>
                  )}
                  {review.code === "state-unavailable" && onRetry && (
                    <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onRetry}>
                      Try again
                    </button>
                  )}
                  <Link className="text-link small" href="/farmhands">
                    Back to Farmhands <Icon name="arrow" />
                  </Link>
                </div>

                <details className="game-fine-print">
                  <summary>Try a different pairing link</summary>
                  <div className="game-fine-print-body">{renderPasteForm(true)}</div>
                </details>
              </div>
            </section>
          );
        })()
      ) : review.kind === "preview-only" ? (
        <section className="barn-hero-card" data-byo-state={`preview-${review.reason}`}>
          <header className="barn-hero-rail">
            <ByoBadge showArt compact />
            <Status label="Check carefully" kind="warning" />
          </header>
          <div className="byo-section-body">
            <Notice kind="warning">{review.notice}</Notice>

            <FingerprintPlaque pairing={review.pairing} config={config} />

            {review.proposedGrant && (
              (() => {
                const details = formatByoGrantDetails(review.proposedGrant, review.assets, review.nowSeconds);
                return (
                  <section className="hire-step-block" aria-label="Proposed trading limits">
                    <div className="byo-step-head">
                      <span className="byo-step-num" aria-hidden="true">2</span>
                      <div className="byo-step-copy">
                        <h3>Proposed limits from your agent</h3>
                        <p className="small muted">{details.howItEnds}</p>
                      </div>
                    </div>
                    <MetricTileGrid columns={4} ariaLabel="Proposed BYO limits">
                      <MetricTile label="TRADE PAIR" value={details.pairLabel} badge={<span className="badge">Chainlink checked</span>} compact />
                      <MetricTile label="MAX PER TRADE" value={details.maxPerTradeLabel} badge={<span className="badge">On-chain cap</span>} compact />
                      <MetricTile label="TOTAL BUDGET" value={details.totalBudgetLabel} badge={<span className="badge">Gross ceiling</span>} compact />
                      <MetricTile label="RATE AND END" value={details.rateLabel} compact>
                        <p className="small muted">{details.endDateLabel}</p>
                      </MetricTile>
                    </MetricTileGrid>
                  </section>
                );
              })()
            )}

            <div className="actions">
              {review.reason === "connect-wallet" && (
                <Link className="game-btn game-btn-gold" href="/connect">
                  <Icon name="wallet" /> Connect owner wallet
                </Link>
              )}
              {review.reason === "switch-network" && onSwitchNetwork && (
                <button
                  type="button"
                  className="game-btn game-btn-gold"
                  onClick={() => onSwitchNetwork(review.pairing.chainId)}
                >
                  Use {config.name}
                </button>
              )}
              {review.reason === "no-initial-grant" && (
                <Link
                  className="game-btn game-btn-wood"
                  href={`/permissions?vault=${review.pairing.pairing.vault}&operator=custom`}
                >
                  <Icon name="permit" /> Set limits manually
                </Link>
              )}
              <Link className="text-link small" href={vaultHref("/vault", review.pairing.pairing.vault)}>
                Open vault <Icon name="arrow" />
              </Link>
            </div>
          </div>
        </section>
      ) : (
        /* READY TO REVIEW AND SIGN */
        (() => {
          const {
            pairing,
            risk,
            transaction,
            proposedGrant,
            effectiveGrant,
            assets,
            replacingGrantIds,
            activePlanLabel,
            tightened,
            nowSeconds,
          } = review;

          const details = formatByoGrantDetails(effectiveGrant, assets, nowSeconds);
          const isReplacing = replacingGrantIds.length > 0;
          const isDangerous = risk === "Dangerous";
          const dangerConfirmed = !isDangerous || dangerInput.trim().toLowerCase() === "i understand";
          const replaceConfirmed = !isReplacing || confirmedReplace;
          const readyToSign = canSign && matchedFingerprint && replaceConfirmed && dangerConfirmed && phase === "editing";
          const showTighten = tightenOpen || isDangerous || Boolean(tightened);
          const reasonView = renderProposalReasonView(pairing.initial?.payload.reason);
          const whatThisDoes = isReplacing
            ? `Replaces the current plan on your vault and lets your own agent spend up to ${details.totalBudgetLabel} trading ${details.pairLabel} through ${details.endDayOnly}.`
            : `Lets your own agent spend up to ${details.totalBudgetLabel} trading ${details.pairLabel} at up to ${details.maxPerTradeLabel} per trade through ${details.endDayOnly}.`;

          const finePrintRows: [string, string][] = [
            ["Vault", pairing.pairing.vault],
            ["Agent operator", pairing.pairing.operator],
            ["Agent reporter", pairing.pairing.reporter],
            ["Swap adapter", `${assets.adapter.name} · ${assets.adapter.address}`],
            ["Allowed routes", `${effectiveGrant.routeHashes.length} reviewed route`],
            ...(isReplacing
              ? ([["Permissions replaced", replacingGrantIds.map((id) => id.toString()).join(", ")]] as [string, string][])
              : []),
            ["Pairing digest", pairing.digest],
            ["Calldata size", `${(transaction.data.length - 2) / 2} bytes`],
            ["Signer", account ?? "Not connected"],
          ];

          if (phase === "in-flight") {
            return (
              <FlowInFlightCard
                config={config}
                status={txState.status === "pending" ? "pending" : "signing"}
                hash={txHash}
                artwork={art.customAgentFarmhand}
                title={isReplacing ? "Replacing your current plan with your own agent…" : "Pairing your own agent on-chain…"}
              />
            );
          }

          if (phase === "confirmed") {
            return (
              <>
                <FlowDoneScene
                  config={config}
                  hash={txHash}
                  eyebrow="Agent paired on-chain"
                  title="Your own agent is paired"
                  artwork={art.customAgentFarmhand}
                  summary={
                    <p>
                      {isReplacing ? "Your previous plan was stopped and " : ""}
                      <strong>Your own agent</strong> now holds on-chain limits for <strong>{details.pairLabel}</strong> up to{" "}
                      <strong>{details.totalBudgetLabel}</strong> through <strong>{details.endDayOnly}</strong>. Only your wallet can withdraw.
                    </p>
                  }
                  details={
                    <p className="small muted">
                      4-word code: <span className="mono">{pairing.fingerprint.display}</span> · Your agent can now run a practice check and authorize its reporter wallet.
                    </p>
                  }
                  primary={{ label: "Watch your agent", href: vaultHref("/vault", pairing.pairing.vault) }}
                  secondary={{ label: "Open agent requests", href: vaultHref("/inbox", pairing.pairing.vault) }}
                />

                <OptionalGasCard
                  config={config}
                  operator={pairing.pairing.operator}
                  canSign={canSign}
                  gasAmount={gasAmount}
                  onGasAmountChange={onGasAmountChange}
                  gasFeeEstimateLabel={gasFeeEstimateLabel}
                  gasTxState={gasTxState}
                  gasTxCancelled={gasTxCancelled}
                  onSendGas={onSendGas}
                />
              </>
            );
          }

          if (phase === "unconfirmed" && txHash) {
            return (
              <FlowUnconfirmedCard
                config={config}
                hash={txHash}
                detail={txState.status === "unconfirmed" ? txState.error : undefined}
                onCheckAgain={() => onRetry?.()}
                fallback={{ label: "Open your vault", href: vaultHref("/vault", pairing.pairing.vault) }}
              />
            );
          }

          if (phase === "reverted") {
            return (
              <FlowRevertedCard
                config={config}
                hash={txHash}
                error={txState.status === "failed" ? txState.error : "Transaction reverted on-chain."}
                onReset={() => onResetTx?.()}
                resetLabel="Back to pairing review"
              />
            );
          }

          return (
            <>
              <section className="barn-hero-card" data-byo-state="ready" data-byo-risk={risk}>
                <header className="barn-hero-rail">
                  <ByoBadge showArt compact />
                  <div className="actions">
                    {isReplacing && <Status label="Replaces current plan" kind="warning" />}
                    <Status label={risk} kind={riskStatusKind(risk)} />
                  </div>
                </header>

                <div className="byo-section-body">
                  {isReplacing && (
                    <Notice kind="warning">
                      <strong>
                        Replace {activePlanLabel ?? "your current plan"} with your own agent.
                      </strong>{" "}
                      One plan runs per vault at a time. Signing ends {replacingGrantIds.length === 1 ? "the current permission" : `all ${replacingGrantIds.length} current permissions`} and starts your own agent in one atomic transaction.
                    </Notice>
                  )}

                  {isDangerous && (
                    <Notice kind="danger">
                      <strong>Higher limits than Careful defaults.</strong> Tighten the numbers below to bring this into Careful bounds, or confirm explicitly before signing.
                    </Notice>
                  )}

                  {/* STEP 1: FINGERPRINT */}
                  <FingerprintPlaque pairing={pairing} config={config} />

                  <label className="flow-check byo-confirm-check">
                    <input
                      type="checkbox"
                      checked={matchedFingerprint}
                      onChange={(e) => setMatchedFingerprint(e.target.checked)}
                    />
                    <span>
                      <strong>I matched all four words and the last six characters</strong> with what my agent printed.
                    </span>
                  </label>

                  {/* STEP 2: TYPED PLAN, LIMITS, AND HOW IT ENDS */}
                  <section className="hire-step-block" aria-label="Your plan, limits, and how it ends">
                    <div className="byo-step-head">
                      <span className="byo-step-num" aria-hidden="true">2</span>
                      <div className="byo-step-copy">
                        <h3>Your plan, limits, and how it ends</h3>
                        <p className="small muted">
                          Every number below comes directly from the signed on-chain fields. Your vault enforces each limit before any swap can run.
                        </p>
                      </div>
                    </div>

                    <PlanPath
                      started={{
                        value: `${details.pairLabel} · ${details.totalBudgetLabel} budget`,
                        detail: isReplacing ? "Replaces current plan in one signature." : "Starts when you sign below.",
                      }}
                      rightNow={{
                        value: `Up to ${details.maxPerTradeLabel} per trade`,
                        detail: `${details.rateLabel} · Clamps to cash in your vault.`,
                      }}
                      howItEnds={{
                        value: `Budget spent, cash used, or ${details.endDayOnly}`,
                        detail: "Your tokens stay in your vault until you withdraw.",
                      }}
                      activeBeat="started"
                      ariaLabel="Paired agent plan path"
                    />

                    <MetricTileGrid columns={4} ariaLabel="Signed agent limits">
                      <MetricTile
                        label="TRADE PAIR"
                        value={details.pairLabel}
                        badge={<span className="badge">Chainlink checked</span>}
                        compact
                      >
                        <p className="small muted">Adapter: {details.adapterName}</p>
                      </MetricTile>
                      <MetricTile
                        label="MAX PER TRADE"
                        value={details.maxPerTradeLabel}
                        badge={<span className="badge">{tightened?.maxAmountPerTrade ? "Tightened" : "On-chain cap"}</span>}
                        compact
                      >
                        <p className="small muted">Clamped to vault balance</p>
                      </MetricTile>
                      <MetricTile
                        label="TOTAL BUDGET"
                        value={details.totalBudgetLabel}
                        badge={<span className="badge">{tightened?.totalBudget ? "Tightened" : "Gross ceiling"}</span>}
                        compact
                      >
                        <p className="small muted">Max spent across all swaps</p>
                      </MetricTile>
                      <MetricTile
                        label="RATE AND END"
                        value={details.rateLabel}
                        badge={<span className="badge">{tightened?.expiry || tightened?.maxExecutionsPerWindow || tightened?.windowSeconds ? "Tightened" : "On-chain"}</span>}
                        compact
                      >
                        <p className="small muted">{details.endDateLabel}</p>
                      </MetricTile>
                    </MetricTileGrid>

                    {reasonView && (
                      <div className="hire-contract-box">
                        <span className="fh-qa-kicker">TYPED REASON FROM AGENT</span>
                        <p className="hire-contract-sentence">
                          {reasonView.isCustomCode ? <code className="plan-watch-code">{reasonView.text}</code> : reasonView.text}
                        </p>
                        {reasonView.isCustomCode && reasonView.fields.length > 0 && (
                          <details className="game-fine-print">
                            <summary>Read the fine print · custom reason fields</summary>
                            <div className="game-fine-print-body">
                              <Kv rows={reasonView.fields.map((f) => [f.key, f.formatted])} />
                            </div>
                          </details>
                        )}
                      </div>
                    )}

                    <div className="fh-risk-box" role="note" aria-label="Worst-case risk and wallet responsibility">
                      <span className="fh-risk-kicker">
                        <Icon name="alert" /> HONEST RISK AND WALLET RESPONSIBILITY
                      </span>
                      <p>{BYO_WORST_CASE_LINE}</p>
                      <p className="small muted">{BYO_NO_LIABILITY_NOTICE}</p>
                    </div>
                  </section>

                  {/* STEP 3: TIGHTEN LIMITS DOWNWARD */}
                  <section className="hire-step-block" aria-label="Tighten limits">
                    <div className="money-tile-head">
                      <div className="byo-step-head">
                        <span className="byo-step-num" aria-hidden="true">3</span>
                        <div className="byo-step-copy">
                          <h3>Tighten limits if you want</h3>
                          <p className="small muted">Lower any cap, budget, rate, or end date before signing.</p>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="game-btn game-btn-parchment game-btn-sm"
                        aria-expanded={showTighten}
                        onClick={() => setTightenOpen((prev) => !prev)}
                      >
                        <Icon name="tools" /> {showTighten ? "Hide limit editor" : "Tighten limits"}
                      </button>
                    </div>

                    {showTighten && (
                      <TightenLimitsForm
                        key={`${proposedGrant.maxAmountPerTrade}-${proposedGrant.totalBudget}-${proposedGrant.expiry}`}
                        proposed={proposedGrant}
                        inputSymbol={assets.input.symbol}
                        inputDecimals={assets.input.decimals}
                        nowSeconds={nowSeconds}
                        applied={tightened}
                        onApply={onApplyTightening}
                      />
                    )}
                  </section>

                  {/* STEP 4: WALLET PREVIEW AND SINGLE OWNER TRANSACTION */}
                  <section className="hire-step-block" aria-label="Approve with owner wallet">
                    <div className="byo-step-head">
                      <span className="byo-step-num" aria-hidden="true">4</span>
                      <div className="byo-step-copy">
                        <h3>Review and sign one transaction</h3>
                        <p className="small muted">
                          Simulated on-chain before MetaMask opens. Nothing is signed until you confirm in your wallet.
                        </p>
                      </div>
                    </div>

                    <WalletPreview
                      heading="Before MetaMask opens"
                      whatThisDoes={whatThisDoes}
                      targetAddress={transaction.to}
                      targetLabel="your vault"
                      fundsMovedSummary="None · only your wallet can withdraw"
                      estimatedFeeLabel={estimatedFeeLabel}
                      chainName={config.name}
                      cancelled={txCancelled}
                      finePrintRows={finePrintRows}
                    />

                    {isReplacing && (
                      <label className="flow-check byo-confirm-check">
                        <input
                          type="checkbox"
                          checked={confirmedReplace}
                          onChange={(e) => setConfirmedReplace(e.target.checked)}
                        />
                        <span>
                          <strong>Replace the current plan on this vault</strong> in this same transaction.
                        </span>
                      </label>
                    )}

                    {isDangerous && (
                      <label className="field byo-danger-confirm">
                        <span>Type I understand to approve limits above Careful defaults</span>
                        <input
                          type="text"
                          className="input"
                          placeholder="I understand"
                          value={dangerInput}
                          onChange={(e) => setDangerInput(e.target.value)}
                        />
                      </label>
                    )}

                    {txState.status === "failed" && !txCancelled && (
                      <Notice kind="danger">{txState.error}</Notice>
                    )}

                    <div className="actions">
                      <button
                        type="button"
                        className="game-btn game-btn-gold"
                        disabled={!readyToSign}
                        onClick={onSign}
                      >
                        <Icon name="permit" />{" "}
                        {isReplacing ? "Replace plan and sign" : "Sign with owner wallet"}
                      </button>
                      <button
                        type="button"
                        className="game-btn game-btn-parchment game-btn-sm"
                        aria-expanded={showGasOptional}
                        onClick={() => setShowGasOptional((prev) => !prev)}
                      >
                        <Icon name="wallet" />{" "}
                        {showGasOptional ? "Hide gas transfer" : "Send gas to your agent"}
                      </button>
                      <Link className="text-link small" href={vaultHref("/vault", pairing.pairing.vault)}>
                        Cancel <Icon name="arrow" />
                      </Link>
                    </div>
                  </section>
                </div>
              </section>

              {showGasOptional && (
                <OptionalGasCard
                  config={config}
                  operator={pairing.pairing.operator}
                  canSign={canSign}
                  gasAmount={gasAmount}
                  onGasAmountChange={onGasAmountChange}
                  gasFeeEstimateLabel={gasFeeEstimateLabel}
                  gasTxState={gasTxState}
                  gasTxCancelled={gasTxCancelled}
                  onSendGas={onSendGas}
                />
              )}
            </>
          );
        })()
      )}
    </div>
  );
}

/**
 * Live `/agents/pair` screen.
 * Decodes and verifies the `#fragment` strictly through lib/byo, reads live chain state via existing wagmi/chain helpers,
 * supports downward-only tightening, atomic Replace when a plan is active, WalletPreview, one owner tx, and optional gas funding.
 */
export function PairAgentScreen() {
  const { config, account, canSign, pickChain, selectVault } = useFarm();
  const { list } = useFarmVaults();
  const params = useSearchParams();
  const client = usePublicClient({ chainId: config.id });
  const wagmi = useConfig();
  const { mutate: switchChain } = useSwitchChain();
  const pairTx = useTx();
  const gasTx = useTx();

  const [fragmentInput, setFragmentInput] = useState(() =>
    typeof window !== "undefined" && window.location.hash.length > 1 ? window.location.hash : "",
  );
  const [tighten, setTighten] = useState<GrantTightening | undefined>();
  const [reviewRecord, setReviewRecord] = useState<{ key: string; state: PairReviewState }>();
  const [feeRecord, setFeeRecord] = useState<{ key: string; label?: string }>();
  const [gasFeeRecord, setGasFeeRecord] = useState<{ key: string; label?: string }>();
  const [txCancelled, setTxCancelled] = useState(false);
  const [gasTxCancelled, setGasTxCancelled] = useState(false);
  const [gasAmount, setGasAmount] = useState(() => (config.nativeSymbol === "HBAR" ? "2.5" : "0.01"));
  const [reloadNonce, setReloadNonce] = useState(0);

  // Sync fragment on browser hashchange events.
  useEffect(() => {
    const onHashChange = () => {
      const raw = window.location.hash;
      if (raw && raw.length > 1) {
        setFragmentInput(raw);
        setTighten(undefined);
        setTxCancelled(false);
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const extractedFragment = extractFragmentInput(fragmentInput);
  const urlVaultParam = params.get("vault")?.trim();
  const explicitUrlVault =
    urlVaultParam && isAddress(urlVaultParam, { strict: false }) ? (urlVaultParam.toLowerCase() as Address) : undefined;

  const reviewKey = extractedFragment
    ? JSON.stringify([
        extractedFragment,
        config.id,
        account ?? "",
        canSign,
        explicitUrlVault ?? "",
        reloadNonce,
        tighten
          ? {
              cap: tighten.maxAmountPerTrade?.toString(),
              budget: tighten.totalBudget?.toString(),
              expiry: tighten.expiry?.toString(),
              maxExec: tighten.maxExecutionsPerWindow,
              window: tighten.windowSeconds,
            }
          : null,
      ])
    : "";

  const baseReview: PairReviewState = useMemo(
    () =>
      !extractedFragment
        ? { kind: "empty" }
        : reviewRecord?.key === reviewKey
          ? reviewRecord.state
          : { kind: "empty" },
    [extractedFragment, reviewRecord, reviewKey],
  );
  const loading = Boolean(extractedFragment) && reviewRecord?.key !== reviewKey;
  const estimatedFeeLabel = feeRecord?.key === reviewKey ? feeRecord.label : undefined;

  const targetVault =
    baseReview.kind === "ready" || baseReview.kind === "preview-only"
      ? baseReview.pairing.pairing.vault
      : baseReview.kind === "blocked" && baseReview.pairing
        ? baseReview.pairing.pairing.vault
        : undefined;

  const vaultStateQuery = useVaultState(config, targetVault);
  const activePlanLabel = (() => {
    const state = vaultStateQuery.data;
    if (!state) return undefined;
    const hosted = deriveVaultHostedFarmhand({ config, state, settingsState: { kind: "none" } });
    if (hosted.status === "active") return hosted.identity.name;
    const activeGrants = state.grants.filter((g) => !g.revoked && g.expiry >= state.nowSeconds);
    if (activeGrants.length > 0) return "your current agent";
    return undefined;
  })();

  const review: PairReviewState = useMemo(
    () => (baseReview.kind === "ready" ? { ...baseReview, activePlanLabel } : baseReview),
    [baseReview, activePlanLabel],
  );

  // Verify fragment strictly via lib/byo whenever fragment, wallet, chain, or tightening changes.
  useEffect(() => {
    if (!extractedFragment) return;

    const controller = new AbortController();
    let active = true;

    const run = async () => {
      const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
      let verified: VerifiedPairing;
      try {
        verified = await verifyPairingBundle(decodeFragment(extractedFragment), config.id);
      } catch (err) {
        if (!active) return;
        const code: BlockCode = err instanceof ByoError ? err.code : "malformed";
        setReviewRecord({ key: reviewKey, state: { kind: "blocked", code } });
        return;
      }

      try {
        checkLinkTime(verified.pairing, nowSeconds);
      } catch (err) {
        if (!active) return;
        const code: BlockCode = err instanceof ByoError ? err.code : "expired";
        setReviewRecord({ key: reviewKey, state: { kind: "blocked", code, pairing: verified } });
        return;
      }

      if (explicitUrlVault && !same(explicitUrlVault, verified.pairing.vault)) {
        if (!active) return;
        setReviewRecord({ key: reviewKey, state: { kind: "blocked", code: "vault-mismatch", pairing: verified } });
        return;
      }

      const initialGrant =
        verified.initial?.payload.kind === "permit.grant" ? verified.initial.payload.grant : undefined;
      const manifestAssets = initialGrant ? resolveAssetsFromManifest(config.id, initialGrant) : undefined;

      if (!account || !canSign || !client) {
        if (!active) return;
        setReviewRecord({
          key: reviewKey,
          state: {
            kind: "preview-only",
            pairing: verified,
            reason: !account ? "connect-wallet" : "switch-network",
            notice: !account
              ? `Connect the wallet that owns vault ${shortAddress(verified.pairing.vault)} to finish checking on-chain state and sign.`
              : `Switch your wallet to ${config.name} to verify vault state and sign.`,
            assets: manifestAssets,
            proposedGrant: initialGrant,
            nowSeconds,
          },
        });
        return;
      }

      const context: ReviewContext = {
        client,
        chainId: config.id,
        vault: verified.pairing.vault,
        account,
        now: nowSeconds,
        signal: controller.signal,
      };

      let result = await reviewPairingFragment(extractedFragment, context, { tighten });
      let replacingGrantIds: readonly bigint[] = [];

      if (result.risk === "Blocked" && result.code === "replace-required" && result.activeGrantIds?.length) {
        replacingGrantIds = result.activeGrantIds;
        result = await reviewPairingFragment(extractedFragment, context, {
          tighten,
          replaceGrantIds: replacingGrantIds,
        });
      }

      if (!active || controller.signal.aborted) return;

      if (result.risk === "Blocked") {
        setReviewRecord({ key: reviewKey, state: { kind: "blocked", code: result.code, pairing: verified } });
        return;
      }

      if (!result.transaction || !result.grant || !result.assets || !initialGrant) {
        setReviewRecord({
          key: reviewKey,
          state: {
            kind: "preview-only",
            pairing: verified,
            reason: "no-initial-grant",
            notice:
              "This pairing link verified both agent wallets, but it does not carry initial trading limits. Ask your agent for a pairing link with limits, or set limits manually.",
            nowSeconds,
          },
        });
        return;
      }

      if (list.some((item) => same(item.vault, verified.pairing.vault))) {
        selectVault(verified.pairing.vault);
      }

      setReviewRecord({
        key: reviewKey,
        state: {
          kind: "ready",
          pairing: verified,
          risk: result.risk,
          transaction: result.transaction,
          proposedGrant: initialGrant,
          effectiveGrant: result.grant,
          assets: result.assets,
          replacingGrantIds,
          tightened: tighten,
          nowSeconds,
        },
      });

      const fee = await estimateNetworkFee(client, result.transaction, config.chain.nativeCurrency);
      if (active) setFeeRecord({ key: reviewKey, label: fee?.label });
    };

    void run();

    return () => {
      active = false;
      controller.abort();
    };
  }, [extractedFragment, reviewKey, config, account, canSign, client, tighten, explicitUrlVault, list, selectVault]);

  const gasOperator = review.kind === "ready" ? review.pairing.pairing.operator : undefined;
  const gasKey = gasOperator ? `${config.id}:${account ?? ""}:${gasOperator}:${gasAmount.trim()}` : "";
  const gasFeeEstimateLabel = gasFeeRecord?.key === gasKey ? gasFeeRecord.label : undefined;

  // Estimate native gas transfer fee whenever operator and gasAmount are ready.
  useEffect(() => {
    if (!client || !account || !canSign || !gasOperator) return;
    const trimmed = gasAmount.trim();
    if (!/^\d+(\.\d+)?$/.test(trimmed)) return;
    let value: bigint;
    try {
      value = parseUnits(trimmed, config.chain.nativeCurrency.decimals);
      if (value <= 0n) return;
    } catch {
      return;
    }
    let active = true;
    void estimateNetworkFee(
      client,
      { account, to: gasOperator, data: "0x", value },
      config.chain.nativeCurrency,
    ).then((fee) => {
      if (active) setGasFeeRecord({ key: gasKey, label: fee?.label });
    });
    return () => {
      active = false;
    };
  }, [client, account, canSign, gasOperator, gasAmount, gasKey, config.chain.nativeCurrency]);

  const handleFragmentSubmit = useCallback(
    (raw: string) => {
      const extracted = extractFragmentInput(raw);
      setFragmentInput(extracted);
      setTighten(undefined);
      setTxCancelled(false);
      pairTx.reset();
      gasTx.reset();
      if (typeof window !== "undefined" && extracted.startsWith("#")) {
        window.history.replaceState(null, "", extracted);
      }
    },
    [pairTx, gasTx],
  );

  const handleSwitchNetwork = useCallback(
    (chainId: number) => {
      pickChain(chainId);
      switchChain({ chainId: chainId as SupportedChainId });
    },
    [pickChain, switchChain],
  );

  const handleSign = useCallback(async () => {
    if (review.kind !== "ready" || !client || !account || !canSign) return;
    const fragment = extractFragmentInput(fragmentInput);
    if (!fragment) return;
    setTxCancelled(false);

    // Re-run lib/byo review immediately before handing to MetaMask.
    const fresh = await reviewPairingFragment(
      fragment,
      { client, chainId: config.id, vault: review.pairing.pairing.vault, account },
      { tighten: review.tightened, replaceGrantIds: review.replacingGrantIds },
    );
    if (fresh.risk === "Blocked" || !fresh.transaction) {
      setReviewRecord({
        key: reviewKey,
        state: {
          kind: "blocked",
          code: fresh.risk === "Blocked" ? fresh.code : "payload-invalid",
          pairing: review.pairing,
        },
      });
      return;
    }

    const tx = fresh.transaction;
    let rejected = false;
    await pairTx.run(config.id, async () => {
      const connection = getConnection(wagmi);
      if (connection.chainId !== tx.chainId || !connection.address || !same(connection.address, tx.account)) {
        throw new Error("The connected wallet or network changed. Review the pairing again.");
      }
      try {
        return await sendTransaction(wagmi, {
          chainId: tx.chainId,
          account: tx.account,
          to: tx.to,
          data: tx.data,
        });
      } catch (err) {
        if (isWalletRejectionError(err)) rejected = true;
        throw err;
      }
    });
    if (rejected) {
      setTxCancelled(true);
      pairTx.reset();
    }
  }, [review, client, account, canSign, fragmentInput, config.id, reviewKey, wagmi, pairTx]);

  const handleSendGas = useCallback(async () => {
    if (review.kind !== "ready" || !account || !canSign) return;
    const trimmed = gasAmount.trim();
    if (!/^\d+(\.\d+)?$/.test(trimmed)) return;
    const value = parseUnits(trimmed, config.chain.nativeCurrency.decimals);
    if (value <= 0n) return;
    const operator = review.pairing.pairing.operator;
    setGasTxCancelled(false);

    let rejected = false;
    await gasTx.run(config.id, async () => {
      const connection = getConnection(wagmi);
      if (connection.chainId !== config.id || !connection.address || !same(connection.address, account)) {
        throw new Error("The connected wallet or network changed.");
      }
      try {
        return await sendTransaction(wagmi, {
          chainId: config.id,
          account,
          to: operator,
          value,
        });
      } catch (err) {
        if (isWalletRejectionError(err)) rejected = true;
        throw err;
      }
    });
    if (rejected) {
      setGasTxCancelled(true);
      gasTx.reset();
    }
  }, [review, account, canSign, gasAmount, config.chain.nativeCurrency.decimals, config.id, wagmi, gasTx]);

  const queryVaultRaw = params.get("vault");
  const navVault =
    (queryVaultRaw && isAddress(queryVaultRaw) ? (queryVaultRaw as Address) : undefined) ??
    targetVault ??
    list[0]?.vault;

  return (
    <div className="ff-agents-page">
      <AgentsSubnav active="pair" vault={navVault} chainId={config.id} chainName={config.name} />
      <PairAgentView
      config={config}
      account={account}
      canSign={canSign}
      fragmentInput={fragmentInput}
      onFragmentSubmit={handleFragmentSubmit}
      loading={loading}
      review={review}
      estimatedFeeLabel={estimatedFeeLabel}
      gasFeeEstimateLabel={gasFeeEstimateLabel}
      txState={pairTx.state}
      txCancelled={txCancelled}
      onApplyTightening={(next) => {
        setTighten(next);
        setTxCancelled(false);
      }}
      onSign={() => void handleSign()}
      onResetTx={() => {
        pairTx.reset();
        setTxCancelled(false);
      }}
      gasAmount={gasAmount}
      onGasAmountChange={setGasAmount}
      gasTxState={gasTx.state}
      gasTxCancelled={gasTxCancelled}
      onSendGas={() => void handleSendGas()}
      onRetry={() => setReloadNonce((n) => n + 1)}
      onSwitchNetwork={handleSwitchNetwork}
      />
    </div>
  );
}
