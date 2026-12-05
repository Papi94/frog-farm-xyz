"use client";

import Link from "next/link";
import { NoVaultGuard } from "@/components/NoVaultGuard";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAddress, parseUnits, type Address, type Hex, type PublicClient } from "viem";
import { useConfig, usePublicClient, useSwitchChain } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";
import { frogVaultAbi } from "@/abi";
import { art } from "@/art/manifest";
import { AgentsSubnav } from "@/components/AgentsSubnav";
import {
  BYO_NO_LIABILITY_PARTS,
  BYO_NO_LIABILITY_SUMMARY,
  BYO_WORST_CASE_LINE,
  ByoBadge,
  PAIR_FRAGMENT_SESSION_KEY,
  TightenLimitsForm,
  checkPreSignPairingDrift,
  clearByoFragment,
  describeBlockCode,
  describeOperatorGasBalance,
  describePriceBound,
  extractFragmentInput,
  formatByoGrantDetails,
  formatReplacedPlanSentence,
  isWalletRejectionError,
  readInitialByoFragment,
  renderProposalReasonView,
  resolveScopedValue,
  riskStatusKind,
  saveByoFragment,
  type ByoAssetSummary,
  type ScopedState,
} from "@/components/byo";
import { useFarm, useFarmVaults, vaultHref } from "@/components/FarmContext";
import { ConnectWalletModal } from "@/components/GameModals";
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
import { chainConfigs, getChainConfig, type ChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { useCurrentFarmhandSettings } from "@/farmhands/settings/hooks";
import { ByoError, decodeFragment, type GrantFields } from "@/lib/byo/bundle";
import { reviewPairingFragment, type GrantTightening, type ReviewContext } from "@/lib/byo/proposal";
import { pinnedDeployment, type BlockCode, type Risk } from "@/lib/byo/risk";
import { checkLinkTime, verifyPairingBundle, type VerifiedPairing } from "@/lib/byo/verify";
import { GRANT_PAGE_SIZE, fetchGrant, verifyVaultOrigin } from "@/lib/chainReads";
import { deriveVaultHostedFarmhand, describeCurrentSettingsState } from "@/lib/currentSettingsState";
import { byoChainAvailability } from "@/lib/farmhandRoster";
import { shortAddress } from "@/lib/format";
import { useActivity, useTx, useVaultState } from "@/lib/hooks";
import { txFlowPhase, txHashOf } from "@/lib/journey";
import { estimateNetworkFee } from "@/lib/networkFee";
import type { PriceBound } from "@/lib/priceCheck";
import { same } from "@/lib/reports/envelopes";
import type { TxState } from "@/lib/tx";

export type PairReviewState =
  | { kind: "empty" }
  | { kind: "blocked"; code: BlockCode; pairing?: VerifiedPairing; targetChainId?: number }
  | {
      kind: "preview-only";
      pairing: VerifiedPairing;
      reason: "connect-wallet" | "switch-network" | "no-initial-grant";
      notice: string;
      assets?: ByoAssetSummary;
      proposedGrant?: GrantFields;
      /** True when read-only on-chain inspection finds live active permissions on the vault before connecting. */
      hasRunningPlan?: boolean;
      nowSeconds: bigint;
    }
  | {
      kind: "ready";
      pairing: VerifiedPairing;
      risk: Risk;
      priceBound?: PriceBound;
      transaction: { chainId: number; account: Address; to: Address; data: Hex; value: 0n };
      proposedGrant: GrantFields;
      effectiveGrant: GrantFields;
      assets: ByoAssetSummary;
      replacingGrantIds: readonly bigint[];
      activePlanLabel?: string;
      tightened?: GrantTightening;
      estimatedFeeLabel?: string;
      nowSeconds: bigint;
      /** Bumped whenever a pre-sign re-review detects changed state so confirmations reset. */
      recheckRevision?: number;
      recheckNotice?: string;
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
  /** Current native gas balance of the agent operator wallet in wei, read on-chain. */
  operatorBalanceWei?: bigint;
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
  /** Opens inline wallet connection without leaving the pairing page or dropping the #fragment. */
  onConnectWallet?: () => void;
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

/** Upper bound on grant IDs scanned during pre-connect preview; over-limit vaults return false without paging. */
export const MAX_PREVIEW_GRANT_SCAN = 200n;

async function scanVerifiedVaultRunningPlan(
  client: Pick<PublicClient, "readContract" | "getBlock">,
  vault: Address,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const [nextGrantId, block] = await Promise.all([
    client.readContract({ address: vault, abi: frogVaultAbi, functionName: "nextGrantId" }),
    client.getBlock(),
  ]);
  if (signal?.aborted || nextGrantId <= 1n) return false;
  if (nextGrantId - 1n > MAX_PREVIEW_GRANT_SCAN) return false;

  for (let id = 1n; id < nextGrantId; id += BigInt(GRANT_PAGE_SIZE)) {
    if (signal?.aborted) return false;
    const page: bigint[] = [];
    for (let cursor = id; cursor < nextGrantId && page.length < GRANT_PAGE_SIZE; cursor++) {
      page.push(cursor);
    }
    const grants = await Promise.all(page.map((grantId) => fetchGrant(client, vault, grantId)));
    if (signal?.aborted) return false;
    if (grants.some((g) => g && !g.revoked && g.expiry >= block.timestamp)) {
      return true;
    }
  }
  return false;
}

/**
 * Read-only check for live vault grants before a wallet is connected so owners see replace warnings upfront.
 * Verifies the vault came from the pinned FrogVaultFactory FIRST (matching loadReviewContext), bounds the scan,
 * and honours the abort signal; an unverified vault never triggers nextGrantId/getGrant reads or influences the UI.
 */
export async function readVaultHasRunningPlan(
  client: Pick<PublicClient, "getChainId" | "getCode" | "getBlockNumber" | "getLogs" | "readContract" | "getBlock">,
  config: ChainConfig,
  vault: Address,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    if (signal?.aborted) return false;
    const deployment = pinnedDeployment(config.id);
    if (!deployment || !config.factory || !same(deployment.factory.address, config.factory)) {
      return false;
    }
    if ((await client.getChainId()) !== config.id) return false;
    if (signal?.aborted) return false;

    const origin = await verifyVaultOrigin(client as PublicClient, config, vault);
    if (signal?.aborted || origin.status !== "verified") return false;

    return await scanVerifiedVaultRunningPlan(client, vault, signal);
  } catch {
    return false;
  }
}

export interface ResolvePairScreenReviewResult {
  state: PairReviewState;
  operatorBalanceWei?: bigint;
  verifiedVault?: Address;
}

/**
 * Full pairing review state machine executed by `PairAgentScreen`.
 * Before connecting a wallet, verifies the vault's FrogVaultFactory origin FIRST; an unverified vault
 * immediately resolves to `blocked` (`unverified-vault`) with zero vault contract reads and zero plan data shown.
 */
export async function resolvePairScreenReview(opts: {
  extractedFragment: string;
  config: ChainConfig;
  account?: Address;
  canSign: boolean;
  client?: PublicClient;
  explicitUrlVault?: Address;
  tighten?: GrantTightening;
  nowSeconds?: bigint;
  signal?: AbortSignal;
}): Promise<ResolvePairScreenReviewResult | undefined> {
  const { extractedFragment, config, account, canSign, client, explicitUrlVault, tighten, signal } = opts;
  const nowSeconds = opts.nowSeconds ?? BigInt(Math.floor(Date.now() / 1000));
  let bytes: Uint8Array | undefined;
  let verified: VerifiedPairing;
  try {
    bytes = decodeFragment(extractedFragment);
    verified = await verifyPairingBundle(bytes, config.id);
  } catch (err) {
    if (signal?.aborted) return undefined;
    const code: BlockCode = err instanceof ByoError ? err.code : "malformed";
    let targetChainId: number | undefined;
    if (code === "chain-mismatch" && bytes) {
      for (const candidate of chainConfigs) {
        if (candidate.id === config.id) continue;
        try {
          await verifyPairingBundle(bytes, candidate.id);
          targetChainId = candidate.id;
          break;
        } catch {
          // Keep checking supported chains without parsing bundle bytes manually.
        }
      }
    }
    if (signal?.aborted) return undefined;
    return { state: { kind: "blocked", code, targetChainId } };
  }

  try {
    checkLinkTime(verified.pairing, nowSeconds);
  } catch (err) {
    if (signal?.aborted) return undefined;
    const code: BlockCode = err instanceof ByoError ? err.code : "expired";
    return { state: { kind: "blocked", code, pairing: verified } };
  }

  if (explicitUrlVault && !same(explicitUrlVault, verified.pairing.vault)) {
    if (signal?.aborted) return undefined;
    return { state: { kind: "blocked", code: "vault-mismatch", pairing: verified } };
  }

  const initialGrant =
    verified.initial?.payload.kind === "permit.grant" ? verified.initial.payload.grant : undefined;
  const manifestAssets = initialGrant ? resolveAssetsFromManifest(config.id, initialGrant) : undefined;

  if (!account || !canSign || !client) {
    if (!client) {
      return { state: { kind: "blocked", code: "state-unavailable", pairing: verified } };
    }
    const deployment = pinnedDeployment(config.id);
    if (!deployment || !config.factory || !same(deployment.factory.address, config.factory)) {
      return { state: { kind: "blocked", code: "unsupported-deployment", pairing: verified } };
    }
    try {
      if ((await client.getChainId()) !== config.id) {
        return { state: { kind: "blocked", code: "chain-mismatch", pairing: verified, targetChainId: verified.chainId } };
      }
      if (signal?.aborted) return undefined;
      const origin = await verifyVaultOrigin(client, config, verified.pairing.vault);
      if (signal?.aborted) return undefined;
      if (origin.status !== "verified") {
        return { state: { kind: "blocked", code: "unverified-vault", pairing: verified } };
      }
    } catch {
      if (signal?.aborted) return undefined;
      return { state: { kind: "blocked", code: "state-unavailable", pairing: verified } };
    }

    const hasRunningPlan = await scanVerifiedVaultRunningPlan(client, verified.pairing.vault, signal).catch(() => false);
    if (signal?.aborted) return undefined;
    const targetChainName = getChainConfig(verified.chainId)?.name ?? "the link's network";
    return {
      state: {
        kind: "preview-only",
        pairing: verified,
        reason: !account ? "connect-wallet" : "switch-network",
        notice: !account
          ? `Connect the wallet that owns vault ${shortAddress(verified.pairing.vault)} to finish checking on-chain state and sign.`
          : `Use ${targetChainName} in your wallet to verify vault state and sign.`,
        assets: manifestAssets,
        proposedGrant: initialGrant,
        hasRunningPlan,
        nowSeconds,
      },
    };
  }

  const context: ReviewContext = {
    client,
    chainId: config.id,
    vault: verified.pairing.vault,
    account,
    now: nowSeconds,
    signal,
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

  if (signal?.aborted) return undefined;

  if (result.risk === "Blocked") {
    return { state: { kind: "blocked", code: result.code, pairing: verified } };
  }

  if (!result.transaction || !result.grant || !result.assets || !initialGrant) {
    return {
      state: {
        kind: "preview-only",
        pairing: verified,
        reason: "no-initial-grant",
        notice:
          "This pairing link verified both agent wallets, but it does not carry initial trading limits. Ask your agent for a pairing link with limits, or set limits manually.",
        nowSeconds,
      },
    };
  }

  if (!result.priceBound) {
    return { state: { kind: "blocked", code: "state-unavailable", pairing: verified } };
  }

  const [fee, opBal] = await Promise.all([
    estimateNetworkFee(
      client,
      { account: result.transaction.account, to: result.transaction.to, data: result.transaction.data },
      config.chain.nativeCurrency,
    ),
    client.getBalance({ address: verified.pairing.operator }).catch(() => undefined),
  ]);
  if (signal?.aborted) return undefined;

  return {
    verifiedVault: verified.pairing.vault,
    operatorBalanceWei: opBal,
    state: {
      kind: "ready",
      pairing: verified,
      risk: result.risk,
      priceBound: result.priceBound,
      transaction: result.transaction,
      proposedGrant: initialGrant,
      effectiveGrant: result.grant,
      assets: result.assets,
      replacingGrantIds,
      tightened: tighten,
      estimatedFeeLabel: fee?.label,
      nowSeconds,
    },
  };
}

function FingerprintPlaque({
  pairing,
  config,
  operatorBalanceWei,
}: {
  pairing: VerifiedPairing;
  config: ChainConfig;
  operatorBalanceWei?: bigint;
}) {
  const [copiedCode, setCopiedCode] = useState(false);
  const gasStatus = describeOperatorGasBalance(operatorBalanceWei, config.chain.nativeCurrency);

  const copyCode = async () => {
    try {
      await navigator.clipboard?.writeText(pairing.fingerprint.display);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1500);
    } catch {
      // Clipboard access can be unavailable in restricted contexts.
    }
  };

  return (
    <section className="hire-step-block byo-fingerprint-card" aria-label="Match the 4-word agent code">
      <div className="byo-step-head">
        <span className="home-beat-num" aria-hidden="true">1</span>
        <div className="byo-step-copy">
          <h3>Match the 4-word code</h3>
          <p className="small muted">
            Confirm these four words and the last six characters match what your agent printed in your terminal.
          </p>
        </div>
      </div>

      <div className="byo-fingerprint-display" aria-label={`Agent fingerprint ${pairing.fingerprint.display}`}>
        <div className="byo-row-head">
          <div className="byo-word-row">
            {pairing.fingerprint.words.map((word, index) => (
              <span key={`${word}-${index}`} className="byo-word-chip">
                {word}
              </span>
            ))}
            <span className="byo-word-sep" aria-hidden="true">·</span>
            <code className="byo-suffix-chip">{pairing.fingerprint.operatorSuffix}</code>
          </div>
          <button type="button" className="game-btn game-btn-parchment game-btn-sm" onClick={() => void copyCode()}>
            <Icon name={copiedCode ? "check" : "copy"} /> {copiedCode ? "Copied" : "Copy code"}
          </button>
        </div>
        <span className="sr-only">{pairing.fingerprint.display}</span>
      </div>

      <Kv
        rows={[
          ["Vault", <AddressText key="v" config={config} address={pairing.pairing.vault} full />],
          ["Agent operator wallet", <AddressText key="op" config={config} address={pairing.pairing.operator} full />],
          ...(gasStatus.balanceLabel
            ? ([
                [
                  "Agent operator gas",
                  gasStatus.status === "low"
                    ? `${gasStatus.balanceLabel} · Low gas`
                    : `${gasStatus.balanceLabel} · Ready for swap fees`,
                ],
              ] as [string, string][])
            : []),
          ["Agent reporter wallet", <AddressText key="rep" config={config} address={pairing.pairing.reporter} full />],
        ]}
      />
    </section>
  );
}

function OptionalGasCard({
  config,
  operator,
  operatorBalanceWei,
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
  operatorBalanceWei?: bigint;
  canSign: boolean;
  gasAmount: string;
  onGasAmountChange: (value: string) => void;
  gasFeeEstimateLabel?: string;
  gasTxState: TxState;
  gasTxCancelled: boolean;
  onSendGas: () => void;
}) {
  const presets = gasPresetsFor(config.nativeSymbol);
  const gasStatus = describeOperatorGasBalance(operatorBalanceWei, config.chain.nativeCurrency);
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

  const renderTransferForm = () => (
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
            placeholder={`Amount in ${config.nativeSymbol}`}
            value={gasAmount}
            disabled={gasBusy}
            onChange={(e) => onGasAmountChange(e.target.value)}
          />
        </label>
      </div>

      <WalletPreview
        heading="Before your wallet opens"
        whatThisDoes={
          parsedAmount
            ? `Sends ${gasAmount.trim()} ${config.nativeSymbol} from your wallet to your agent operator wallet for swap gas.`
            : `Enter an amount of ${config.nativeSymbol} to send to your agent operator wallet for swap gas.`
        }
        targetAddress={operator}
        targetLabel="your agent operator wallet"
        fundsMoved={
          parsedAmount
            ? [
                {
                  symbol: config.nativeSymbol,
                  before: "Your wallet",
                  after: shortAddress(operator),
                  delta: `-${gasAmount.trim()} ${config.nativeSymbol}`,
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
          {gasBusy
            ? "Sending gas…"
            : parsedAmount
              ? `Send ${gasAmount.trim()} ${config.nativeSymbol} to your agent`
              : `Send ${config.nativeSymbol} to your agent`}
        </button>
        {!gasBusy && (!canSign || !parsedAmount) && (
          <small className="barn-disabled-reason">
            {!canSign
              ? "Connect the vault owner wallet to send gas."
              : "Enter a gas amount above zero."}
          </small>
        )}
      </div>
    </>
  );

  return (
    <section
      className="barn-hero-card byo-gas-card"
      data-operator-gas={gasStatus.status}
      aria-label="Agent operator gas balance"
    >
      <header className="barn-hero-rail">
        <div>
          <span className="barn-kicker">
            <Icon name="wallet" /> AGENT OPERATOR GAS
          </span>
          <h2>
            {gasStatus.status === "low" ? "Top up agent gas" : "Agent operator gas balance"}
          </h2>
        </div>
        {gasStatus.status === "funded" ? (
          <Status label="Gas ready" kind="success" />
        ) : gasStatus.status === "low" ? (
          <Status label="Low gas" kind="warning" />
        ) : (
          <Status label="Optional" kind="neutral" />
        )}
      </header>

      <div className="byo-section-body">
        <Kv
          rows={[
            ["Agent operator wallet", <AddressText key="gas-op" config={config} address={operator} full />],
            [
              `Current ${config.nativeSymbol} balance`,
              gasStatus.balanceLabel ?? "Could not read balance right now",
            ],
          ]}
        />

        {gasConfirmed ? (
          <Notice kind="success">
            <strong>Sent {gasAmount.trim()} {config.nativeSymbol} to your agent wallet.</strong>{" "}
            <span className="mono">{shortAddress(operator)}</span> now has gas for swaps.
          </Notice>
        ) : gasStatus.status === "low" ? (
          <>
            <Notice kind="warning">
              <strong>Agent operator gas is low.</strong>{" "}
              Your agent operator wallet holds {gasStatus.balanceLabel}. Send a small amount of {config.nativeSymbol} if you want it to cover network fees for swaps. It never holds vault funds and cannot withdraw from your vault.
            </Notice>
            {renderTransferForm()}
          </>
        ) : gasStatus.status === "funded" ? (
          <>
            <Notice kind="info">
              <strong>No top-up needed right now.</strong>{" "}
              Your agent operator wallet already holds {gasStatus.balanceLabel} for swap fees. It never holds vault funds and cannot withdraw from your vault.
            </Notice>
            <details className="game-fine-print">
              <summary>Send extra {config.nativeSymbol} anyway</summary>
              <div className="game-fine-print-body">{renderTransferForm()}</div>
            </details>
          </>
        ) : (
          <>
            <p className="small muted">
              Check your agent operator wallet&apos;s {config.nativeSymbol} balance before sending gas so you do not overfund it. It never holds vault funds and cannot withdraw from your vault.
            </p>
            <details className="game-fine-print">
              <summary>Send {config.nativeSymbol} to your agent</summary>
              <div className="game-fine-print-body">{renderTransferForm()}</div>
            </details>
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
  operatorBalanceWei,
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
  onConnectWallet,
}: PairAgentViewProps) {
  const [pasteText, setPasteText] = useState(fragmentInput);
  const [matchedRecord, setMatchedRecord] = useState<ScopedState<boolean>>({ key: "", value: false });
  const [replaceRecord, setReplaceRecord] = useState<ScopedState<boolean>>({ key: "", value: false });
  const [dangerRecord, setDangerRecord] = useState<ScopedState<string>>({ key: "", value: "" });
  const [tightenOpenRecord, setTightenOpenRecord] = useState<ScopedState<boolean | null>>({ key: "", value: null });

  const readyDigest = review.kind === "ready" ? review.pairing.digest : "";
  const confirmKey = review.kind === "ready" ? `${review.pairing.digest}:${review.recheckRevision ?? 0}` : "";
  const dangerKey = review.kind === "ready" ? `${review.pairing.digest}:${review.risk}:${review.recheckRevision ?? 0}` : "";

  const matchedFingerprint = resolveScopedValue(matchedRecord, confirmKey, false);
  const confirmedReplace = resolveScopedValue(replaceRecord, confirmKey, false);
  const dangerInput = resolveScopedValue(dangerRecord, dangerKey, "");
  const tightenOpen = resolveScopedValue(tightenOpenRecord, readyDigest, null);

  const phase = txFlowPhase(txState);
  const txHash = txHashOf(txState);
  const byo = byoChainAvailability(config.id, config.name);

  const handlePasteSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setMatchedRecord({ key: "", value: false });
    setReplaceRecord({ key: "", value: false });
    setDangerRecord({ key: "", value: "" });
    setTightenOpenRecord({ key: "", value: null });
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
        <Link className="text-link small" href="/agents">
          ← Back to Agents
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
      ) : !byo.canPair ? (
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
                <Icon name="book" /> Set up your agent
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
              Run <code className="mono">propose_permission</code> from your own agent and open the link it prints, or paste the link below.
            </p>
            {renderPasteForm(false)}
            <Notice kind="info">
              <strong>Normal owner transaction only.</strong> Frog Farm never asks you to sign an off-chain message to link an agent.
            </Notice>
          </div>
        </section>
      ) : review.kind === "blocked" ? (
        (() => {
          const targetChainId = review.targetChainId ?? review.pairing?.chainId;
          const targetChain = targetChainId !== undefined ? getChainConfig(targetChainId) : undefined;
          const info = describeBlockCode(review.code, { targetChainName: targetChain?.name });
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
                  <Link className="text-link small" href="/agents">
                    ← Back to Agents
                  </Link>
                </div>
              </div>
            </section>
          );
        })()
      ) : review.kind === "preview-only" ? (
        (() => {
          const targetChain = getChainConfig(review.pairing.chainId);
          return (
            <section className="barn-hero-card" data-byo-state={`preview-${review.reason}`}>
              <header className="barn-hero-rail">
                <ByoBadge showArt compact />
                <div className="actions">
                  {review.hasRunningPlan && <Status label="Replaces current plan" kind="warning" />}
                  <Status label="Check carefully" kind="warning" />
                </div>
              </header>
              <div className="byo-section-body">
                <Notice kind="warning">{review.notice}</Notice>

                <FingerprintPlaque
                  pairing={review.pairing}
                  config={config}
                  operatorBalanceWei={operatorBalanceWei}
                />

                {review.proposedGrant && (
                  (() => {
                    const details = formatByoGrantDetails(review.proposedGrant, review.assets, review.nowSeconds);
                    return (
                      <section className="hire-step-block" aria-label="Proposed trading limits">
                        <div className="byo-step-head">
                          <span className="home-beat-num" aria-hidden="true">2</span>
                          <div className="byo-step-copy">
                            <h3>Proposed limits from your agent</h3>
                            <p className="small muted">{details.howItEnds}</p>
                          </div>
                        </div>
                        <MetricTileGrid columns={4} ariaLabel="Proposed BYO limits">
                          <MetricTile label="TRADE PAIR" value={details.pairLabel} badge={<span className="badge">Chainlink checked</span>} compact />
                          <MetricTile label="MAX PER TRADE" value={details.maxPerTradeLabel} badge={<span className="badge">On-chain cap</span>} compact />
                          <MetricTile label="TOTAL BUDGET" value={details.totalBudgetLabel} badge={<span className="badge">Max total</span>} compact />
                          <MetricTile label="RATE AND END" value={details.rateLabel} compact>
                            <p className="small muted">{details.endDateLabel}</p>
                          </MetricTile>
                        </MetricTileGrid>
                      </section>
                    );
                  })()
                )}

                {review.hasRunningPlan && (
                  <Notice kind="warning">
                    <strong>This vault has a running plan. Pairing will replace it.</strong>
                  </Notice>
                )}

                <div className="actions">
                  {review.reason === "connect-wallet" && (
                    <button
                      type="button"
                      className="game-btn game-btn-gold"
                      onClick={() => onConnectWallet?.()}
                    >
                      <Icon name="wallet" /> Connect owner wallet
                    </button>
                  )}
                  {review.reason === "switch-network" && targetChain && onSwitchNetwork && (
                    <button
                      type="button"
                      className="game-btn game-btn-gold"
                      onClick={() => onSwitchNetwork(targetChain.id)}
                    >
                      Use {targetChain.name}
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
          );
        })()
      ) : (
        /* READY TO REVIEW AND SIGN */
        (() => {
          const {
            pairing,
            risk,
            priceBound,
            transaction,
            proposedGrant,
            effectiveGrant,
            assets,
            replacingGrantIds,
            activePlanLabel,
            tightened,
            estimatedFeeLabel: reviewFeeLabel,
            nowSeconds,
            recheckNotice,
          } = review;

          const effectiveFeeLabel = reviewFeeLabel ?? estimatedFeeLabel;
          const details = formatByoGrantDetails(effectiveGrant, assets, nowSeconds);
          const priceBoundInfo = describePriceBound(priceBound, config.testnet);
          const isUnboundedPrice = priceBound === "unbounded";
          const priceBoundBlocked = priceBound === undefined || (isUnboundedPrice && !config.testnet);
          const isReplacing = replacingGrantIds.length > 0;
          const replacedPlanSentence = isReplacing
            ? formatReplacedPlanSentence(activePlanLabel, replacingGrantIds)
            : undefined;
          const isDangerous = risk === "Dangerous";
          const dangerConfirmed = !isDangerous || dangerInput.trim().toLowerCase() === "i understand";
          const replaceConfirmed = !isReplacing || confirmedReplace;
          const readyToSign =
            canSign && !priceBoundBlocked && matchedFingerprint && replaceConfirmed && dangerConfirmed && phase === "editing";
          const signDisabledReason = priceBoundBlocked
            ? priceBound === undefined
              ? "Price bound could not be verified. Reopen this link before signing."
              : "Blocked on mainnet: turn the Chainlink price check on or use a guarded adapter."
            : !canSign
              ? "Connect the vault owner wallet to sign."
              : !matchedFingerprint
                ? "Tick the 4-word code box above first."
                : isReplacing && !confirmedReplace
                  ? "Tick the replace confirmation box above first."
                  : isDangerous && !dangerConfirmed
                    ? "Type I understand above to approve higher limits."
                    : undefined;
          const showTighten = tightenOpen ?? (isDangerous || Boolean(tightened));
          const reasonView = renderProposalReasonView(pairing.initial?.payload.reason);
          const whatThisDoes =
            isReplacing && replacedPlanSentence
              ? `${replacedPlanSentence}, and lets your own agent spend up to ${details.totalBudgetLabel} trading ${details.pairLabel} through ${details.endDayOnly}.`
              : `Lets your own agent spend up to ${details.totalBudgetLabel} trading ${details.pairLabel} at up to ${details.maxPerTradeLabel} per trade through ${details.endDayOnly}.`;

          const finePrintRows: [string, string][] = [
            ["Vault", pairing.pairing.vault],
            ["Agent operator", pairing.pairing.operator],
            ["Agent reporter", pairing.pairing.reporter],
            ["Swap adapter", `${assets.adapter.name} · ${assets.adapter.address}`],
            ["Price bound", priceBoundInfo.finePrint],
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
                      <strong>{details.totalBudgetLabel}</strong> through <strong>{details.endDayOnly}</strong>. Only you can withdraw.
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
                  operatorBalanceWei={operatorBalanceWei}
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
              <section
                key={confirmKey}
                className="barn-hero-card"
                data-byo-state="ready"
                data-byo-risk={risk}
                data-byo-confirm-key={confirmKey}
              >
                <header className="barn-hero-rail">
                  <ByoBadge showArt compact />
                  <div className="actions">
                    {isReplacing && <Status label="Replaces current plan" kind="warning" />}
                    <Status label={risk} kind={riskStatusKind(risk)} />
                  </div>
                </header>

                <div className="byo-section-body">
                  {recheckNotice && <Notice kind="warning">{recheckNotice}</Notice>}

                  {isReplacing && replacedPlanSentence && (
                    <Notice kind="warning">
                      <strong>
                        Replace {activePlanLabel ?? "your current plan"} with your own agent.
                      </strong>{" "}
                      {replacedPlanSentence}. One plan runs per vault at a time, so signing switches in one transaction.
                    </Notice>
                  )}

                  {priceBoundInfo.warningText && (
                    <Notice kind={priceBoundInfo.kind === "danger" ? "danger" : "warning"}>
                      <strong>{priceBoundInfo.label}.</strong> {priceBoundInfo.warningText}
                    </Notice>
                  )}

                  {isDangerous && !priceBoundBlocked && (
                    <Notice kind="danger">
                      <strong>
                        {isUnboundedPrice
                          ? "No on-chain price bound on this request."
                          : "Higher limits than Careful defaults."}
                      </strong>{" "}
                      {isUnboundedPrice
                        ? "Tightening amounts below does not add a price floor. Turn the Chainlink price check on or use a guarded adapter, or confirm explicitly before signing on testnet."
                        : "Tighten the numbers below to bring this into Careful bounds, or confirm explicitly before signing."}
                    </Notice>
                  )}

                  {/* STEP 1: FINGERPRINT */}
                  <FingerprintPlaque
                    pairing={pairing}
                    config={config}
                    operatorBalanceWei={operatorBalanceWei}
                  />

                  <label className="flow-check byo-confirm-check">
                    <input
                      type="checkbox"
                      checked={matchedFingerprint}
                      onChange={(e) => setMatchedRecord({ key: confirmKey, value: e.target.checked })}
                    />
                    <span>
                      <strong>I matched all four words and the last six characters</strong> with what my agent printed.
                    </span>
                  </label>

                  {/* STEP 2: TYPED PLAN, LIMITS, AND HOW IT ENDS */}
                  <section className="hire-step-block" aria-label="Your plan, limits, and how it ends">
                    <div className="byo-step-head">
                      <span className="home-beat-num" aria-hidden="true">2</span>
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
                        detail: `${details.rateLabel} · Never more than cash in your vault.`,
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
                        badge={
                          priceBoundInfo.kind === "neutral" ? (
                            <span className="badge">{priceBoundInfo.label}</span>
                          ) : (
                            <Status label={priceBoundInfo.label} kind={priceBoundInfo.kind} />
                          )
                        }
                        compact
                      >
                        <p className="small muted">{priceBoundInfo.tileNote}</p>
                      </MetricTile>
                      <MetricTile
                        label="MAX PER TRADE"
                        value={details.maxPerTradeLabel}
                        badge={<span className="badge">{tightened?.maxAmountPerTrade ? "Tightened" : "On-chain cap"}</span>}
                        compact
                      >
                        <p className="small muted">Limited by cash in your vault</p>
                      </MetricTile>
                      <MetricTile
                        label="TOTAL BUDGET"
                        value={details.totalBudgetLabel}
                        badge={<span className="badge">{tightened?.totalBudget ? "Tightened" : "Max total"}</span>}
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
                        <span className="fh-qa-kicker">WHY YOUR AGENT ASKED</span>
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
                      <div className="byo-notice-stack">
                        <p>{BYO_WORST_CASE_LINE}</p>
                        <p className="small muted">{BYO_NO_LIABILITY_SUMMARY}</p>
                        <details className="game-fine-print">
                          <summary>Read the full notice</summary>
                          <div className="game-fine-print-body byo-notice-stack">
                            <p className="small muted">{BYO_NO_LIABILITY_PARTS.custody}</p>
                            <p className="small muted">{BYO_NO_LIABILITY_PARTS.liability}</p>
                            <p className="small">
                              <strong>{BYO_NO_LIABILITY_PARTS.action}</strong>
                            </p>
                          </div>
                        </details>
                      </div>
                    </div>
                  </section>

                  {/* STEP 3: TIGHTEN LIMITS DOWNWARD */}
                  <section className="hire-step-block" aria-label="Tighten limits">
                    <div className="byo-row-head">
                      <div className="byo-step-head">
                        <span className="home-beat-num" aria-hidden="true">3</span>
                        <div className="byo-step-copy">
                          <h3>Tighten limits if you want</h3>
                          <p className="small muted">Lower any cap, budget, rate, or end date before signing.</p>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="game-btn game-btn-parchment game-btn-sm"
                        aria-expanded={showTighten}
                        onClick={() => setTightenOpenRecord({ key: readyDigest, value: !showTighten })}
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
                      <span className="home-beat-num" aria-hidden="true">4</span>
                      <div className="byo-step-copy">
                        <h3>Review and sign one transaction</h3>
                        <p className="small muted">
                          Simulated on-chain before your wallet opens. Nothing is signed until you confirm in your wallet.
                        </p>
                      </div>
                    </div>

                    <WalletPreview
                      heading="Before your wallet opens"
                      whatThisDoes={whatThisDoes}
                      targetAddress={transaction.to}
                      targetLabel="your vault"
                      fundsMovedSummary="None · only your wallet can withdraw"
                      estimatedFeeLabel={effectiveFeeLabel}
                      chainName={config.name}
                      cancelled={txCancelled}
                      finePrintRows={finePrintRows}
                    />

                    {isReplacing && replacedPlanSentence && (
                      <label className="flow-check byo-confirm-check">
                        <input
                          type="checkbox"
                          checked={confirmedReplace}
                          onChange={(e) => setReplaceRecord({ key: confirmKey, value: e.target.checked })}
                        />
                        <span>
                          <strong>{replacedPlanSentence}</strong> in this same transaction.
                        </span>
                      </label>
                    )}

                    {isDangerous && !priceBoundBlocked && (
                      <label className="field byo-danger-confirm">
                        <span>
                          {isUnboundedPrice
                            ? "Type I understand to approve without an on-chain price bound on testnet"
                            : "Type I understand to approve limits above Careful defaults"}
                        </span>
                        <input
                          type="text"
                          className="input"
                          placeholder="I understand"
                          value={dangerInput}
                          onChange={(e) => setDangerRecord({ key: dangerKey, value: e.target.value })}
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
                      <Link className="text-link small" href={vaultHref("/vault", pairing.pairing.vault)}>
                        Cancel <Icon name="arrow" />
                      </Link>
                    </div>
                    {signDisabledReason && (
                      <small className="barn-disabled-reason">{signDisabledReason}</small>
                    )}
                  </section>
                </div>
              </section>
            </>
          );
        })()
      )}
    </div>
  );
}

function PairAgentWithActivePlan({
  vault,
  config,
  review,
  ...props
}: PairAgentViewProps & { vault: Address }) {
  const vaultStateQuery = useVaultState(config, vault);
  const activity = useActivity(config, vault);
  const currentSettingsQuery = useCurrentFarmhandSettings(config, vault, {
    activity: activity.data?.items,
  });
  const currentSettingsState = describeCurrentSettingsState(config, currentSettingsQuery);
  const activePlanLabel = (() => {
    const state = vaultStateQuery.data;
    if (!state) return undefined;
    const hosted = deriveVaultHostedFarmhand({ config, state, settingsState: currentSettingsState });
    if (hosted.status === "active") return hosted.identity.name;
    const activeGrants = state.grants.filter((g) => !g.revoked && g.expiry >= state.nowSeconds);
    if (activeGrants.length > 0) return "your current agent";
    return undefined;
  })();

  const resolvedReview: PairReviewState =
    review.kind === "ready" ? { ...review, activePlanLabel } : review;

  return <PairAgentView {...props} config={config} review={resolvedReview} />;
}

/**
 * Live `/agents/pair` screen.
 * Decodes and verifies the `#fragment` strictly through lib/byo, reads live chain state via existing wagmi/chain helpers,
 * supports downward-only tightening, atomic Replace when a plan is active, WalletPreview, one owner tx, and balance-aware gas funding.
 */
export function PairAgentScreen() {
  const { config, account, canSign, pickChain, selectVault } = useFarm();
  const { list } = useFarmVaults();
  const listRef = useRef(list);
  useEffect(() => {
    listRef.current = list;
  }, [list]);
  const params = useSearchParams();
  const client = usePublicClient({ chainId: config.id });
  const wagmi = useConfig();
  const { mutate: switchChain } = useSwitchChain();
  const pairTx = useTx();
  const gasTx = useTx();
  const { reset: resetPairTx } = pairTx;
  const { reset: resetGasTx } = gasTx;

  const [fragmentInput, setFragmentInput] = useState(() =>
    typeof window !== "undefined"
      ? readInitialByoFragment(PAIR_FRAGMENT_SESSION_KEY, window.location.hash, window.sessionStorage)
      : "",
  );
  const [connectOpen, setConnectOpen] = useState(false);
  const [tighten, setTighten] = useState<GrantTightening | undefined>();
  const [reviewRecord, setReviewRecord] = useState<{ key: string; state: PairReviewState }>();
  const [operatorBalanceRecord, setOperatorBalanceRecord] = useState<{ key: string; wei: bigint }>();
  const [gasFeeRecord, setGasFeeRecord] = useState<{ key: string; label?: string }>();
  const [txCancelled, setTxCancelled] = useState(false);
  const [gasTxCancelled, setGasTxCancelled] = useState(false);
  const [gasAmount, setGasAmount] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);

  // Sync fragment on browser hashchange events and clear prior tightening/tx state.
  useEffect(() => {
    const onHashChange = () => {
      const raw = window.location.hash;
      const next = raw && raw.length > 1 ? raw : "";
      if (next) {
        saveByoFragment(PAIR_FRAGMENT_SESSION_KEY, next, window.sessionStorage);
      } else {
        clearByoFragment(PAIR_FRAGMENT_SESSION_KEY, window.sessionStorage);
      }
      setFragmentInput(next);
      setTighten(undefined);
      setGasAmount("");
      setTxCancelled(false);
      setGasTxCancelled(false);
      resetPairTx();
      resetGasTx();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [resetPairTx, resetGasTx]);

  const extractedFragment = extractFragmentInput(fragmentInput);

  // Belt-and-braces persistence: keep fragment in sessionStorage and restore location.hash if dropped after connecting.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (pairTx.state.status === "confirmed") {
      clearByoFragment(PAIR_FRAGMENT_SESSION_KEY, window.sessionStorage);
      return;
    }
    if (extractedFragment.startsWith("#") && extractedFragment.length > 1) {
      saveByoFragment(PAIR_FRAGMENT_SESSION_KEY, extractedFragment, window.sessionStorage);
      if (window.location.hash !== extractedFragment) {
        window.history.replaceState(null, "", extractedFragment);
      }
    }
  }, [extractedFragment, pairTx.state.status]);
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

  const review: PairReviewState = useMemo(
    () =>
      !extractedFragment
        ? { kind: "empty" }
        : reviewRecord?.key === reviewKey
          ? reviewRecord.state
          : { kind: "empty" },
    [extractedFragment, reviewRecord, reviewKey],
  );
  const loading = Boolean(extractedFragment) && reviewRecord?.key !== reviewKey;
  const targetOperator =
    review.kind === "ready" || review.kind === "preview-only" ? review.pairing.pairing.operator : undefined;
  const operatorBalanceKey = targetOperator
    ? `${config.id}:${targetOperator}:${gasTx.state.status === "confirmed" ? gasTx.state.hash : ""}`
    : "";
  const operatorBalanceWei =
    operatorBalanceRecord?.key === operatorBalanceKey ? operatorBalanceRecord.wei : undefined;

  // Verify fragment strictly via lib/byo whenever fragment, wallet, chain, or tightening changes.
  useEffect(() => {
    if (!extractedFragment) return;

    const controller = new AbortController();
    let active = true;

    const run = async () => {
      const outcome = await resolvePairScreenReview({
        extractedFragment,
        config,
        account,
        canSign,
        client,
        explicitUrlVault,
        tighten,
        signal: controller.signal,
      });
      if (!active || controller.signal.aborted || !outcome) return;

      if (outcome.verifiedVault && listRef.current.some((item) => same(item.vault, outcome.verifiedVault!))) {
        selectVault(outcome.verifiedVault);
      }
      if (outcome.operatorBalanceWei !== undefined && outcome.state.kind === "ready") {
        setOperatorBalanceRecord({
          key: `${config.id}:${outcome.state.pairing.pairing.operator}:`,
          wei: outcome.operatorBalanceWei,
        });
      }
      setReviewRecord({ key: reviewKey, state: outcome.state });
    };

    void run();

    return () => {
      active = false;
      controller.abort();
    };
  }, [extractedFragment, reviewKey, config, account, canSign, client, tighten, explicitUrlVault, selectVault]);

  // Read and refresh the agent operator's native gas balance on preview and after any gas top-up confirms.
  useEffect(() => {
    if (!client || !targetOperator || !operatorBalanceKey) return;
    if (operatorBalanceRecord?.key === operatorBalanceKey) return;
    let active = true;
    void client
      .getBalance({ address: targetOperator })
      .then((wei) => {
        if (active) setOperatorBalanceRecord({ key: operatorBalanceKey, wei });
      })
      .catch(() => {
        // Balance read is best-effort and never blocks pairing.
      });
    return () => {
      active = false;
    };
  }, [client, targetOperator, operatorBalanceKey, operatorBalanceRecord?.key]);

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
      setGasAmount("");
      setTxCancelled(false);
      setGasTxCancelled(false);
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
    if (review.priceBound === undefined || (review.priceBound === "unbounded" && !config.testnet)) return;
    const fragment = extractFragmentInput(fragmentInput);
    if (!fragment) return;
    setTxCancelled(false);

    const ctx: ReviewContext = { client, chainId: config.id, vault: review.pairing.pairing.vault, account };
    // Re-run lib/byo review immediately before handing to MetaMask.
    const fresh = await reviewPairingFragment(fragment, ctx, {
      tighten: review.tightened,
      replaceGrantIds: review.replacingGrantIds,
    });
    const drift = checkPreSignPairingDrift(
      {
        digest: review.pairing.digest,
        risk: review.risk,
        effectiveGrant: review.effectiveGrant,
        transaction: review.transaction,
      },
      fresh,
    );

    if (drift.outcome === "blocked") {
      setReviewRecord({
        key: reviewKey,
        state: {
          kind: "blocked",
          code: drift.code,
          pairing: review.pairing,
        },
      });
      return;
    }

    if (drift.outcome === "replace-changed") {
      const refreshed = await reviewPairingFragment(fragment, ctx, {
        tighten: review.tightened,
        replaceGrantIds: drift.activeGrantIds,
      });
      if (refreshed.risk === "Blocked" || !refreshed.transaction || !refreshed.grant || !refreshed.assets) {
        setReviewRecord({
          key: reviewKey,
          state: {
            kind: "blocked",
            code: refreshed.risk === "Blocked" ? refreshed.code : "payload-invalid",
            pairing: review.pairing,
          },
        });
        return;
      }
      const refreshedFee = await estimateNetworkFee(
        client,
        {
          account: refreshed.transaction.account,
          to: refreshed.transaction.to,
          data: refreshed.transaction.data,
        },
        config.chain.nativeCurrency,
      );
      setReviewRecord({
        key: reviewKey,
        state: {
          ...review,
          pairing: refreshed.pairing,
          risk: refreshed.risk,
          priceBound: refreshed.priceBound,
          transaction: refreshed.transaction,
          effectiveGrant: refreshed.grant,
          assets: refreshed.assets,
          replacingGrantIds: drift.activeGrantIds,
          estimatedFeeLabel: refreshedFee?.label ?? review.estimatedFeeLabel,
          nowSeconds: BigInt(Math.floor(Date.now() / 1000)),
          recheckRevision: (review.recheckRevision ?? 0) + 1,
          recheckNotice:
            "Active permissions on your vault changed before signing. Review the updated replacement details and confirm again before your wallet opens.",
        },
      });
      return;
    }

    if (drift.outcome === "changed") {
      const refreshedFee = await estimateNetworkFee(
        client,
        {
          account: drift.fresh.transaction.account,
          to: drift.fresh.transaction.to,
          data: drift.fresh.transaction.data,
        },
        config.chain.nativeCurrency,
      );
      setReviewRecord({
        key: reviewKey,
        state: {
          ...review,
          pairing: drift.fresh.pairing,
          risk: drift.fresh.risk,
          priceBound: drift.fresh.priceBound,
          transaction: drift.fresh.transaction,
          effectiveGrant: drift.fresh.grant ?? review.effectiveGrant,
          assets: drift.fresh.assets ?? review.assets,
          estimatedFeeLabel: refreshedFee?.label ?? review.estimatedFeeLabel,
          nowSeconds: BigInt(Math.floor(Date.now() / 1000)),
          recheckRevision: (review.recheckRevision ?? 0) + 1,
          recheckNotice: drift.notice,
        },
      });
      return;
    }

    const tx = drift.transaction;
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
  }, [review, client, account, canSign, fragmentInput, config.id, config.testnet, config.chain.nativeCurrency, reviewKey, wagmi, pairTx]);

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
  const reviewVault =
    review.kind === "ready" || review.kind === "preview-only"
      ? review.pairing.pairing.vault
      : undefined;
  const navVault =
    (queryVaultRaw && isAddress(queryVaultRaw) ? (queryVaultRaw as Address) : undefined) ??
    reviewVault ??
    list[0]?.vault;

  const viewProps: PairAgentViewProps = {
    config,
    account,
    canSign,
    fragmentInput,
    onFragmentSubmit: handleFragmentSubmit,
    loading,
    review,
    estimatedFeeLabel: review.kind === "ready" ? review.estimatedFeeLabel : undefined,
    operatorBalanceWei,
    gasFeeEstimateLabel,
    txState: pairTx.state,
    txCancelled,
    onApplyTightening: (next) => {
      setTighten(next);
      setTxCancelled(false);
    },
    onSign: () => void handleSign(),
    onResetTx: () => {
      pairTx.reset();
      setTxCancelled(false);
    },
    gasAmount,
    onGasAmountChange: setGasAmount,
    gasTxState: gasTx.state,
    gasTxCancelled,
    onSendGas: () => void handleSendGas(),
    onRetry: () => setReloadNonce((n) => n + 1),
    onSwitchNetwork: handleSwitchNetwork,
    onConnectWallet: () => setConnectOpen(true),
  };

  return (
    <div className="ff-agents-page">
      <AgentsSubnav active="pair" vault={navVault} chainId={config.id} chainName={config.name} />
      <NoVaultGuard linked={extractedFragment.startsWith("#") && extractedFragment.length > 1}>
        {review.kind === "ready" && review.replacingGrantIds.length > 0 ? (
          <PairAgentWithActivePlan
            key={extractedFragment}
            vault={review.pairing.pairing.vault}
            {...viewProps}
          />
        ) : (
          <PairAgentView key={extractedFragment} {...viewProps} />
        )}
      </NoVaultGuard>
      {connectOpen && <ConnectWalletModal onClose={() => setConnectOpen(false)} />}
    </div>
  );
}
