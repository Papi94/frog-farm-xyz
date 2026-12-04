"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { Hex } from "viem";
import { art } from "@/art/manifest";
import { ActivityList } from "@/components/ActivityList";
import { vaultHref } from "@/components/FarmContext";
import { GrantCard } from "@/components/GrantCard";
import { fieldHasUnprotectedPermit, permitHref } from "@/components/GrantPermit";
import { GrantReplacement } from "@/components/GrantReplacement";
import { Icon } from "@/components/icons";
import { useAdapterToggle, useRevoke } from "@/components/ownerActions";
import { OwnerTxDialog } from "@/components/OwnerTxDialog";
import { FlowDoneScene } from "@/components/SignedFlowState";
import { SpotArt } from "@/components/SpotArt";
import {
  AddressText,
  ChainLabel,
  EmptyState,
  Kv,
  Notice,
  OwnerNote,
  Passport,
  Status,
  TokenChip,
} from "@/components/ui";
import { OwnerActionNote, ReadError, Skeleton, useVaultScope, VaultGate, type VaultScope } from "@/components/VaultGate";
import { findFeed, findToken } from "@/config/chains";
import { adapterLabel } from "@/lib/adapters";
import type { VaultState } from "@/lib/chainReads";
import type { DepositPreview } from "@/lib/deposit";
import { FIELD_STATUS, fieldStatus, formatUsd, totalUsd } from "@/lib/fieldStatus";
import { formatBps, formatDuration, shortAddress } from "@/lib/format";
import { errorMessage, useActivity, useLocalStorage } from "@/lib/hooks";
import { nextStepAfter } from "@/lib/journey";
import { formatIssuedGrants, grantStatus, parseGrantId } from "@/lib/policy";
import { amountText } from "@/lib/tokens";
import { useDeposit } from "@/lib/useDeposit";

const TABS = [
  ["balances", "Balances"],
  ["permissions", "Permissions"],
  ["farmhand", "Farmhand"],
  ["activity", "Activity"],
] as const;
type Tab = (typeof TABS)[number][0];
type PermitAction = "pause" | "fire" | "change";

function vaultUsdSummary(state: VaultState): { value?: number; partial: boolean; empty: boolean } {
  const usd = totalUsd(state);
  const empty = state.tokens.length > 0 && state.tokens.every((t) => t.balance === 0n);
  if (usd.value !== undefined) return { value: usd.value, partial: usd.partial, empty };
  if (!usd.partial && empty) return { value: 0, partial: false, empty: true };
  return { value: undefined, partial: usd.partial, empty };
}

export function VaultScreen() {
  const scope = useVaultScope();
  const search = useSearchParams();
  const requestedTab = TABS.find(([id]) => id === search.get("tab"))?.[0] ?? "balances";
  const requestedPermit = search.getAll("permit").length === 1 ? search.get("permit") : null;
  const requestedAction = search.get("action");
  const action =
    search.getAll("action").length === 1 && (requestedAction === "pause" || requestedAction === "fire" || requestedAction === "change")
      ? requestedAction
      : undefined;

  return (
    <>
      <Link className="ws-back text-link" href="/farm">
        ← Back to your farms
      </Link>
      {!scope.vault && <h1>Your vault</h1>}
      <VaultGate scope={scope}>
        {(state) => (
          <VaultBody
            key={`${scope.config.id}:${state.address}:${requestedTab}:${requestedPermit}:${action}`}
            scope={scope}
            state={state}
            initialTab={requestedTab}
            requestedPermit={requestedPermit}
            action={action}
          />
        )}
      </VaultGate>
    </>
  );
}

function VaultBody({
  scope,
  state,
  initialTab,
  requestedPermit,
  action,
}: {
  scope: VaultScope;
  state: VaultState;
  initialTab: Tab;
  requestedPermit: string | null;
  action?: PermitAction;
}) {
  const [tab, setTab] = useState(initialTab);
  const [directLink, setDirectLink] = useState(true);
  const stockSection = useRef<HTMLElement>(null);
  const permit =
    directLink && requestedPermit !== null && /^\d{1,78}$/.test(requestedPermit)
      ? parseGrantId(requestedPermit, state.nextGrantId).id
      : undefined;
  const selectTab = (id: Tab) => {
    setDirectLink(false);
    setTab(id);
  };
  const openStock = () => {
    selectTab("balances");
    requestAnimationFrame(() => {
      stockSection.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      stockSection.current?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
    });
  };
  return (
    <>
      <Summary scope={scope} state={state} onStock={openStock} />
      <OwnerActionNote scope={scope} />
      <div className="ws-tabs" role="tablist" aria-label="Vault sections">
        {TABS.map(([id, label], index) => (
          <button
            key={id}
            id={`vault-tab-${id}`}
            type="button"
            role="tab"
            aria-controls="vault-tab-panel"
            aria-selected={tab === id}
            tabIndex={tab === id ? 0 : -1}
            className={`ws-tab ${tab === id ? "is-active" : ""}`}
            onClick={() => selectTab(id)}
            onKeyDown={(event) => {
              const positions: Record<string, number> = {
                ArrowLeft: (index - 1 + TABS.length) % TABS.length,
                ArrowRight: (index + 1) % TABS.length,
                Home: 0,
                End: TABS.length - 1,
              };
              const next = TABS[positions[event.key]]?.[0];
              if (!next) return;
              event.preventDefault();
              selectTab(next);
              document.getElementById(`vault-tab-${next}`)?.focus();
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="ws-vault-body" id="vault-tab-panel" role="tabpanel" aria-labelledby={`vault-tab-${tab}`}>
        {tab === "balances" && <Balances scope={scope} state={state} stockRef={stockSection} />}
        {tab === "permissions" && <Permissions scope={scope} state={state} permit={permit} action={directLink ? action : undefined} />}
        {tab === "farmhand" && <FarmhandTab scope={scope} state={state} />}
        {tab === "activity" && <VaultActivity scope={scope} state={state} permit={permit} />}
      </div>
      <OwnerNote />
    </>
  );
}

function Summary({ scope, state, onStock }: { scope: VaultScope; state: VaultState; onStock: () => void }) {
  const usd = vaultUsdSummary(state);
  const status = fieldStatus(state);
  return (
    <>
      <header className="barn-hero-card">
        <div className="barn-hero-rail">
          <div className="barn-hero-id">
            <span className="barn-kicker">
              <Icon name="barn" /> YOUR VAULT · THE BARN
            </span>
            <h1>{scope.name}</h1>
            <p className="barn-hero-caption">Your vault holds the tokens your Farmhands may trade. Only you can withdraw.</p>
          </div>
          <div className="read-permit-badges">
            <ChainLabel name={scope.config.name} testnet={scope.config.testnet} />
            <Status {...FIELD_STATUS[status]} />
            {fieldHasUnprotectedPermit(state) && <Status label="Price Guard off" kind="danger" />}
          </div>
        </div>

        <div className="barn-hero-body">
          <div className="barn-hero-chest">
            <SpotArt asset={art.vaultBarnChest} className="barn-chest-art" />
            <div>
              <small className="barn-balance-label">Vault balance</small>
              <strong className="barn-hero-value">{usd.value !== undefined ? formatUsd(usd.value) : "—"}</strong>
              <small className="muted">
                {usd.empty
                  ? "Empty vault · Chainlink USD estimate"
                  : usd.value !== undefined
                    ? usd.partial
                      ? "Partial Chainlink USD estimate"
                      : "Chainlink USD estimate"
                    : "Live on-chain token balances"}
              </small>
              <div className="vault-detail-address">
                Owner <AddressText config={scope.config} address={state.owner} />
              </div>
            </div>
          </div>

          <div className="barn-owner-actions" aria-label="Owner-only actions">
            <span className="vault-owner-label">
              <Icon name="lock" /> Owner keys only
            </span>
            <div className="actions">
              <button
                type="button"
                className="game-btn game-btn-gold game-btn-sm"
                title="Deposit tokens into your vault (stock the barn)"
                onClick={onStock}
              >
                <Icon name="sprout" /> Deposit
              </button>
              <Link
                className="game-btn game-btn-wood game-btn-sm"
                title="Withdraw tokens back to your wallet (harvest)"
                href={vaultHref("/withdraw", state.address)}
              >
                <Icon name="crate" /> Withdraw
              </Link>
              <Link
                className="game-btn game-btn-wood game-btn-sm"
                title="Hire a Farmhand or set new trading permissions"
                href={vaultHref("/permissions", state.address)}
              >
                <Icon name="permit" /> Set permissions
              </Link>
              <Link
                className="btn btn-danger btn-small"
                title="Permanently revoke Farmhand trading access"
                href={vaultHref("/revoke", state.address)}
              >
                <Icon name="gate" /> Revoke access
              </Link>
            </div>
            <Link className="text-link small" href={`${vaultHref("/withdraw", state.address)}&ownerCall=1#owner-call`}>
              Advanced owner call →
            </Link>
          </div>
        </div>
      </header>

      {status === "paused" && (
        <Notice kind="warning">The swap adapter for these active permissions is switched off. Enable it under Swap adapters before trades can run.</Notice>
      )}
      {status === "revoked" && (
        <Notice kind="danger">
          Farmhand permissions are revoked. Every later trade under them is blocked on-chain. Your tokens stay safe in your vault and only you can withdraw.
        </Notice>
      )}
      {status === "expired" && (
        <Notice kind="warning">These permissions have expired. Sign new permissions if you want a Farmhand to trade again.</Notice>
      )}
    </>
  );
}

function StockBarnCard({
  scope,
  state,
  sectionRef,
}: {
  scope: VaultScope;
  state: VaultState;
  sectionRef: React.RefObject<HTMLElement | null>;
}) {
  const { config, account, ownerActions } = scope;
  const { prepare, simulate, send } = useDeposit(config, state.address, account, ownerActions);
  const whitelisted = state.tokens.filter((t) => t.config.allowed && t.decimals !== undefined);
  const [selection, setSelection] = useState<string>(whitelisted[0]?.address ?? (state.tokens[0]?.address ?? "native"));
  const [custom, setCustom] = useState("");
  const [amount, setAmount] = useState("");
  const [preparing, setPreparing] = useState(false);
  const [prepError, setPrepError] = useState<string>();
  const [preview, setPreview] = useState<DepositPreview>();
  const [deposited, setDeposited] = useState<{ hash: Hex; amountLabel: string; assetSymbol: string; assetAddress?: string }>();

  const selectedToken = state.tokens.find((t) => t.address === selection);
  const symbolLabel =
    selection === "native"
      ? config.nativeSymbol
      : selection === "custom"
        ? "tokens"
        : selectedToken?.symbol ?? "tokens";
  const quickPresets = symbolLabel.toUpperCase().includes("USD") ? ["10", "50", "100"] : ["0.01", "0.05", "0.1"];
  const nextLinks = nextStepAfter("deposit", state.address);

  const runSimulation = useCallback(
    () => (preview ? simulate(preview) : Promise.reject(new Error("Review the deposit again."))),
    [preview, simulate],
  );

  const reviewDeposit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (preparing || !selection || !amount.trim()) return;
    setPrepError(undefined);
    setPreparing(true);
    try {
      const next = await prepare(
        selection === "native" ? { kind: "native" } : { kind: "erc20", address: selection === "custom" ? custom : selection },
        amount,
      );
      setPreview(next);
    } catch (cause) {
      setPrepError(errorMessage(cause));
    } finally {
      setPreparing(false);
    }
  };

  if (deposited && !preview) {
    const refreshedToken = deposited.assetAddress
      ? state.tokens.find((t) => t.address.toLowerCase() === deposited.assetAddress!.toLowerCase())
      : undefined;
    const balanceLine = refreshedToken && refreshedToken.balance !== undefined
      ? `Current vault balance: ${amountText(refreshedToken.balance, refreshedToken)}.`
      : state.nativeBalance !== undefined && !deposited.assetAddress
        ? `Current native vault balance: ${amountText(state.nativeBalance, config.chain.nativeCurrency)}.`
        : undefined;
    return (
      <section id="deposit-funds" ref={sectionRef} aria-label="Deposit funds">
        <FlowDoneScene
          config={config}
          hash={deposited.hash}
          eyebrow="Deposit confirmed"
          title="Funds deposited!"
          artwork={art.vaultBarnChest}
          summary={
            <p>
              Deposited <strong>{deposited.amountLabel}</strong> into vault <strong>{scope.name}</strong> on {config.name}.
            </p>
          }
          details={balanceLine ? <p className="small muted">{balanceLine}</p> : undefined}
          primary={nextLinks.primary}
          secondary={nextLinks.secondary}
          onAgain={{
            label: "Deposit more",
            onClick: () => {
              setDeposited(undefined);
              setAmount("");
            },
          }}
        />
      </section>
    );
  }

  return (
    <section id="deposit-funds" ref={sectionRef} className="barn-stock-card" aria-label="Deposit funds">
      <div className="barn-stock-head">
        <div>
          <span className="barn-kicker">
            <Icon name="sprout" /> DEPOSIT FUNDS · STOCK THE BARN
          </span>
          <h2>Deposit tokens into your vault</h2>
          <p className="muted small">
            Deposits are a plain ERC-20 <code>transfer</code> (or native transfer) straight into your own vault contract on <strong>{config.name}</strong>. Your Farmhands can only trade inside your permissions, and only your wallet can withdraw.
          </p>
        </div>
        <div className="barn-deposit-address">
          <small>Your vault address</small>
          <AddressText config={config} address={state.address} />
        </div>
      </div>

      <form className="barn-stock-form" onSubmit={reviewDeposit}>
        <div className="barn-stock-tokens" role="radiogroup" aria-label="Choose asset to deposit">
          {whitelisted.map((t) => {
            const active = t.address === selection;
            return (
              <button
                key={t.address}
                type="button"
                role="radio"
                aria-checked={active}
                className={`barn-stock-packet ${active ? "is-selected" : ""}`}
                onClick={() => {
                  setSelection(t.address);
                  setAmount("");
                  setPrepError(undefined);
                }}
              >
                <TokenChip symbol={t.symbol} size="sm" />
                <small>In vault: {t.balance !== undefined ? amountText(t.balance, t) : "?"}</small>
              </button>
            );
          })}
          <button
            type="button"
            role="radio"
            aria-checked={selection === "native"}
            className={`barn-stock-packet ${selection === "native" ? "is-selected" : ""}`}
            onClick={() => {
              setSelection("native");
              setAmount("");
              setPrepError(undefined);
            }}
          >
            <TokenChip symbol={config.nativeSymbol} size="sm" />
            <small>Native currency</small>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={selection === "custom"}
            className={`barn-stock-packet ${selection === "custom" ? "is-selected" : ""}`}
            onClick={() => {
              setSelection("custom");
              setAmount("");
              setPrepError(undefined);
            }}
          >
            <strong>Other token</strong>
            <small>Whitelisted ERC-20</small>
          </button>
        </div>

        {selection === "custom" && (
          <label className="field">
            <span>Token contract address</span>
            <input value={custom} onChange={(e) => setCustom(e.target.value)} disabled={preparing} placeholder="0x…" required />
          </label>
        )}

        {selection === "native" && (
          <Notice kind="info">
            Native {config.nativeSymbol} can only be withdrawn through <strong>Advanced owner call</strong>. For Farmhand trading, deposit whitelisted ERC-20 tokens.
          </Notice>
        )}

        <div className="barn-stock-amount-row">
          <label className="field">
            <span>Amount ({symbolLabel})</span>
            <input
              inputMode="decimal"
              value={amount}
              placeholder="0.00"
              disabled={preparing}
              onChange={(e) => {
                setAmount(e.target.value);
                setPrepError(undefined);
              }}
              required
            />
          </label>
          {selection !== "custom" && (
            <div className="barn-stock-presets" aria-label="Quick deposit amounts">
              {quickPresets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className="game-btn game-btn-wood game-btn-sm"
                  disabled={preparing}
                  onClick={() => {
                    setAmount(preset);
                    setPrepError(undefined);
                  }}
                >
                  {preset} {symbolLabel}
                </button>
              ))}
            </div>
          )}
        </div>

        {prepError && <Notice kind="danger">{prepError}</Notice>}

        <div className="flow-form-submit">
          <p>
            <Icon name="eye" />{" "}
            {ownerActions
              ? "Next, review the exact transfer calldata and eth_call simulation before signing."
              : `Connect the owner wallet on ${config.name} to sign a deposit directly, or send tokens to the vault address above.`}
          </p>
          <button
            type="submit"
            className="game-btn game-btn-gold"
            disabled={!ownerActions || preparing || !selection || !amount.trim() || (selection === "custom" && !custom.trim())}
          >
            <Icon name="sprout" /> {preparing ? "Checking asset…" : "Review deposit"}
          </button>
        </div>
      </form>

      {preview && (
        <OwnerTxDialog
          title="Review deposit"
          receiptTitle="Deposit into your vault"
          artwork={art.vaultBarnChest}
          rows={[
            ["Vault recipient", <span key="vault" className="mono break">{preview.vault}</span>],
            ["Asset", preview.asset.symbol],
            ["Amount", amountText(preview.amount, preview.asset)],
            ["Amount (raw)", preview.amount.toString()],
            ["Call", preview.asset.kind === "erc20" ? "transfer(vault, amount)" : "Native value transfer"],
          ]}
          config={config}
          account={preview.account}
          to={preview.to}
          data={preview.data}
          value={preview.value}
          canSign={ownerActions}
          simulate={runSimulation}
          send={() => send(preview)}
          onClose={() => setPreview(undefined)}
          onCheckAgain={() => void scope.state.refetch()}
          unconfirmedFallback={nextLinks.secondary}
          onSubmitted={(outcome) => {
            setAmount("");
            if (outcome.kind === "confirmed") {
              setDeposited({
                hash: outcome.hash,
                amountLabel: amountText(preview.amount, preview.asset),
                assetSymbol: preview.asset.symbol,
                assetAddress: preview.asset.kind === "erc20" ? preview.asset.address : undefined,
              });
              void scope.state.refetch();
            }
          }}
          renderConfirmed={(outcome) => (
            <FlowDoneScene
              config={config}
              hash={outcome.hash}
              eyebrow="Deposit confirmed"
              title="Funds deposited!"
              artwork={art.vaultBarnChest}
              summary={
                <p>
                  Deposited <strong>{amountText(preview.amount, preview.asset)}</strong> into vault <strong>{scope.name}</strong> on {config.name}.
                </p>
              }
              details={<p className="small muted">Only your wallet can withdraw these funds. Next, hire a Farmhand with strict trading limits.</p>}
              primary={nextLinks.primary}
              secondary={nextLinks.secondary}
              onNavigate={() => setPreview(undefined)}
              onAgain={{
                label: "Deposit more",
                onClick: () => {
                  setPreview(undefined);
                  setDeposited(undefined);
                  setAmount("");
                },
              }}
            />
          )}
          keepOpenWhileBusy
        />
      )}
    </section>
  );
}

function Balances({
  scope,
  state,
  stockRef,
}: {
  scope: VaultScope;
  state: VaultState;
  stockRef: React.RefObject<HTMLElement | null>;
}) {
  const tx = useAdapterToggle(scope);
  return (
    <>
      <StockBarnCard scope={scope} state={state} sectionRef={stockRef} />

      <section className="vault-ledger" role="region" aria-label="Balances">
        <header className="vault-ledger-rail">
          <h2>
            <Icon name="crate" /> Tokens in your vault
          </h2>
          <ChainLabel name={scope.config.name} testnet={scope.config.testnet} />
        </header>
        <table className="vault-balance-table">
          <thead>
            <tr>
              <th scope="col">Token</th>
              <th scope="col">Balance</th>
              <th scope="col">USD estimate</th>
            </tr>
          </thead>
          <tbody>
            {state.nativeBalance !== undefined && scope.config.chain.nativeCurrency && (
              <tr>
                <th scope="row"><TokenChip symbol={scope.config.nativeSymbol} /><small>Native currency</small></th>
                <td>{amountText(state.nativeBalance, scope.config.chain.nativeCurrency)}</td>
                <td>{state.nativeBalance === 0n ? "$0.00" : "No price configured"}</td>
              </tr>
            )}
            {state.tokens.map((t) => (
              <tr key={t.address}>
                <th scope="row">
                  <TokenChip symbol={t.symbol} />
                  <small>{findToken(scope.config, t.address)?.name ?? shortAddress(t.address)}</small>
                </th>
                <td>{t.balance === undefined ? "Unavailable" : amountText(t.balance, t)}</td>
                <td>{t.usdValue !== undefined ? formatUsd(t.usdValue) : t.balance === 0n ? "$0.00" : "No fresh price"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {state.tokens.length === 0 && state.nativeBalance === undefined && <p className="vault-ledger-note">No token balances available on this network yet.</p>}
        <p className="vault-ledger-note">
          USD figures come from each token&apos;s live Chainlink feed when fresh. Real swaps are protected by the vault&apos;s on-chain Price Guard floor.
        </p>
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <span className="eyebrow">PRICE GUARD RULES</span>
            <h2>Allowed tokens</h2>
          </div>
          <Link className="game-btn game-btn-wood game-btn-sm" href={vaultHref("/permissions", scope.vault)}>
            Adjust rules
          </Link>
        </div>
        <div className="table-wrap vault-whitelist-table" role="region" aria-label="Token whitelist" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th>Token</th>
                <th>Price Guard</th>
                <th>Chainlink feed</th>
                <th>Max spread</th>
                <th>Max age</th>
              </tr>
            </thead>
            <tbody>
              {state.tokens.map((t) => {
                const c = t.config;
                return (
                  <tr key={t.address}>
                    <td>
                      <strong>{t.symbol}</strong> <AddressText config={scope.config} address={t.address} />
                    </td>
                    <td>
                      {!c.allowed ? (
                        <Status label="Not whitelisted" />
                      ) : c.oracleCheckDisabled ? (
                        <Status label="Price Guard OFF" kind="danger" />
                      ) : (
                        <Status label="Price Guard on" kind="success" />
                      )}
                    </td>
                    <td>{c.allowed && !c.oracleCheckDisabled ? findFeed(scope.config, c.feed)?.description ?? shortAddress(c.feed) : "—"}</td>
                    <td>{c.allowed ? formatBps(c.maxSpreadBps) : "—"}</td>
                    <td>{c.allowed ? formatDuration(c.maxStaleness) : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card ws-vault-details">
        <div className="card-head">
          <div>
            <span className="eyebrow">VAULT RECORD · LAND DEED</span>
            <h2>Vault details &amp; swap adapters</h2>
          </div>
          <span className="ws-record-seal">
            <Icon name="shield" />
          </span>
        </div>
        <Kv
          rows={[
            ["Vault", <AddressText key="v" config={scope.config} address={state.address} />],
            ["Owner", <AddressText key="o" config={scope.config} address={state.owner} />],
            ["Network", `${scope.config.name} · chain ${scope.config.id}`],
            [
              "Factory origin",
              scope.origin.data?.status === "verified"
                ? `Verified: VaultCreated from ${shortAddress(scope.origin.data.factory)}${scope.origin.data.blockNumber ? ` in block ${scope.origin.data.blockNumber}` : ""}`
                : "Not verified",
            ],
            ["Native fee token", scope.config.nativeSymbol],
            ["Permissions issued", state.nextGrantId <= 1n ? "No permits yet" : formatIssuedGrants(state.nextGrantId)],
          ]}
        />
        <h3>Swap tools (adapters)</h3>
        {state.adapters.length === 0 && <p className="muted small">No swap tools enabled on this vault yet.</p>}
        {state.adapters.map((a) => (
          <div key={a.address} className="ff-adapter-row">
            <span>
              <strong>{adapterLabel(scope.config, a.address)}</strong> <AddressText config={scope.config} address={a.address} />
            </span>
            <Status label={a.enabled ? "Enabled" : "Disabled"} kind={a.enabled ? "success" : "neutral"} />
            {a.enabled && (
              <button type="button" className="btn btn-danger btn-small" onClick={() => tx.open(a.address, false)}>
                Disable tool
              </button>
            )}
          </div>
        ))}
        {tx.dialog}
      </section>
    </>
  );
}

function Permissions({ scope, state, permit, action }: { scope: VaultScope; state: VaultState; permit?: bigint; action?: PermitAction }) {
  const target = state.grants.find((grant) => grant.id === permit);
  const activeTarget = target && grantStatus(target, state.nowSeconds) === "active" ? target : undefined;
  const pauseTrigger = useRef<HTMLButtonElement | null>(null);
  const restorePauseFocus = useCallback(() => {
    if (pauseTrigger.current?.isConnected) pauseTrigger.current.focus();
    else document.getElementById("vault-tab-permissions")?.focus();
  }, []);
  const revoke = useRevoke(scope, state, {
    pause: true,
    initial: action === "pause" || action === "fire" ? activeTarget : undefined,
    restoreFocus: restorePauseFocus,
  });
  const [changing, setChanging] = useState(action === "change" ? activeTarget?.id : undefined);
  const changeGrant = state.grants.find((grant) => grant.id === changing);
  const replacement = useRef<HTMLDivElement>(null);
  const changeTrigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (changing !== undefined) replacement.current?.focus();
  }, [changing]);
  const closeReplacement = useCallback(() => {
    setChanging(undefined);
    if (changeTrigger.current?.isConnected) changeTrigger.current.focus();
    else document.getElementById("vault-tab-permissions")?.focus();
  }, []);

  if (state.grants.length === 0) {
    return (
      <EmptyState
        eyebrow="No signed contracts yet"
        title="Hire your first Farmhand"
        description="Start with Careful, Standard, or Busy limits and read the exact on-chain fine print before you seal the permit."
        art="permission-gate"
        actions={
          <Link className="game-btn game-btn-gold" href={vaultHref("/permissions", scope.vault)}>
            Hire a Farmhand
          </Link>
        }
      />
    );
  }

  const ordered = target ? [target, ...state.grants.filter((grant) => grant.id !== target.id)] : state.grants;
  const activeList = ordered.filter((g) => grantStatus(g, state.nowSeconds) === "active");
  const retiredList = ordered.filter((g) => grantStatus(g, state.nowSeconds) !== "active");

  const renderCard = (g: VaultState["grants"][number]) => (
    <GrantCard
      key={g.id.toString()}
      grant={g}
      state={state}
      config={scope.config}
      selected={g.id === permit}
      footer={
        <div className="read-permit-actions">
          {grantStatus(g, state.nowSeconds) === "active" && (
            <>
              <button
                type="button"
                className="btn btn-secondary btn-small"
                onClick={(event) => {
                  changeTrigger.current = event.currentTarget;
                  setChanging(g.id);
                }}
              >
                Change limits
              </button>
              <button
                type="button"
                className="btn btn-danger btn-small"
                title="Permanently revoke this permission on-chain (send Farmhand home)"
                onClick={(event) => {
                  pauseTrigger.current = event.currentTarget;
                  revoke.open([g]);
                }}
              >
                Revoke
              </button>
            </>
          )}
          <Link className="text-link" href={permitHref(state.address, g.id, "activity")}>
            See activity
          </Link>
        </div>
      }
    />
  );

  return (
    <>
      <div className="ws-grants-intro">
        <div>
          <h2>Trading permissions</h2>
          <p className="muted">Active permissions show exact on-chain spend and trade limits remaining. Change limits or revoke a Farmhand permanently anytime.</p>
        </div>
        <div className="actions">
          <Link className="game-btn game-btn-gold game-btn-sm" href={vaultHref("/permissions", scope.vault)}>
            <Icon name="permit" /> New permission
          </Link>
          <Link className="btn btn-danger btn-small" href={vaultHref("/revoke", scope.vault)}>
            <Icon name="gate" /> Revoke access
          </Link>
        </div>
      </div>

      {state.omittedGrants > 0n && (
        <Notice kind="warning">
          Showing the newest permits. {state.omittedGrants.toString()} older permit(s) aren&apos;t listed here.{" "}
          <Link className="text-link" href={vaultHref("/revoke", scope.vault)}>
            Look up and revoke an older permit by ID
          </Link>
          .
        </Notice>
      )}
      {action && !activeTarget && (
        <Notice kind="warning">That permit isn&apos;t active or is outside the newest permits loaded here.</Notice>
      )}
      {changeGrant && (
        <div ref={replacement} className="permit-replacement-focus" tabIndex={-1} role="region" aria-label="Change permit limits">
          <GrantReplacement key={changeGrant.id.toString()} scope={scope} state={state} grant={changeGrant} onClose={closeReplacement} />
        </div>
      )}
      {activeList.length > 0 && (
        <div className="ws-grant-cards">{activeList.map(renderCard)}</div>
      )}
      {retiredList.length > 0 && (
        <section className="barn-retired-section" aria-label="Retired permits">
          <div className="barn-retired-head">
            <h3>{activeList.length > 0 ? `Retired permits (${retiredList.length})` : "Retired permits (archived)"}</h3>
            <span className="small muted">No remaining budget or trading authority</span>
          </div>
          <div className="ws-grant-cards">{retiredList.map(renderCard)}</div>
        </section>
      )}
      {revoke.dialog}
    </>
  );
}

function FarmhandTab({ scope, state }: { scope: VaultScope; state: VaultState }) {
  const [stored] = useLocalStorage(`frogfarm:params:${scope.config.id}:${state.address.toLowerCase()}:stock-trader:v1`);
  let params: Record<string, unknown> | undefined;
  try {
    params = stored ? (JSON.parse(stored) as Record<string, unknown>) : undefined;
  } catch {
    params = undefined;
  }
  if (state.grants.length === 0) {
    return (
      <EmptyState
        eyebrow="Your crew starts here"
        title="No Farmhand assigned yet."
        description="Meet the crew and draft a bounded work contract when you're ready."
        actions={
          <Link className="game-btn game-btn-gold" href={vaultHref("/farmhands", scope.vault)}>
            Meet the Farmhands
          </Link>
        }
      />
    );
  }
  const operators = [...new Set(state.grants.map((g) => g.operator))];
  const knownFarmhand = operators.some((operator) => operator.toLowerCase() === scope.config.farmhandOperator?.toLowerCase());
  return (
    <>
      <section className="ws-assignment-passport">
        {knownFarmhand && (
          <div className="game-resting-banner">
            <SpotArt asset={art.restingFarmhand} className="game-resting-art" />
            <div>
              <Status label="Not working yet" kind="neutral" />
              <h3>Taking a breather on {scope.config.name}</h3>
              <p className="muted">
                The Farmhand automation service isn&apos;t running on this testnet yet. You can still sign, adjust, and revoke real on-chain permits.
              </p>
            </div>
          </div>
        )}
        {knownFarmhand && (
          <Passport
            farmhand={scope.config.farmhand}
            chain={scope.config}
            status={{ label: "Not working yet", kind: "neutral" }}
            actions={
              <Link className="game-btn game-btn-gold game-btn-sm" href={vaultHref("/configure", scope.vault)}>
                Edit working instructions
              </Link>
            }
          />
        )}
        <p className="ws-passport-note">
          On-chain permits name {operators.map((o) => shortAddress(o)).join(", ")} as operator.
          {knownFarmhand && " The Farmhand service is not running yet."}
        </p>
      </section>
      <div className="grid-2">
        <section className="card">
          <span className="eyebrow">WORKING INSTRUCTIONS</span>
          <h3>Operating parameters</h3>
          {params ? (
            <Kv rows={Object.entries(params).map(([k, v]) => [k, String(v)])} />
          ) : (
            <p className="muted">No instructions saved in this browser yet.</p>
          )}
          <p className="ws-support-copy">These instructions guide the strategy. They never widen on-chain permit limits.</p>
        </section>
        <section className="card ws-permission-note">
          <span className="ws-record-seal">
            <Icon name="lock" />
          </span>
          <span className="eyebrow">VAULT-ENFORCED LIMITS</span>
          <h3>On-chain fence</h3>
          <p>Signed permits bound the operator independently of working instructions, including spend caps, rate windows, and the Chainlink Price Guard.</p>
          <Link className="game-btn game-btn-wood game-btn-sm" href={`${vaultHref("/vault", state.address)}&tab=permissions`}>
            View signed permits
          </Link>
          <p className="ws-support-copy">Changing a portrait never changes authority.</p>
        </section>
      </div>
    </>
  );
}

function VaultActivity({ scope, state, permit }: { scope: VaultScope; state: VaultState; permit?: bigint }) {
  const activity = useActivity(scope.config, state.address);
  if (activity.error)
    return (
      <ReadError title="Ledger read failed" retrying={activity.isFetching} onRetry={() => void activity.refetch()}>
        {errorMessage(activity.error)}
      </ReadError>
    );
  if (!activity.data) return <Skeleton label="Reading vault events" />;
  const items = permit === undefined ? activity.data.items : activity.data.items.filter((entry) => entry.args.grantId === permit);
  return (
    <>
      {permit !== undefined && (
        <div className="permit-activity-header">
          <h2>Ledger for permit #{permit.toString()}</h2>
          <Link className="text-link" href={`${vaultHref("/vault", state.address)}&tab=activity`}>
            See full vault ledger
          </Link>
        </div>
      )}
      <p className="muted small">
        On-chain vault events in blocks {activity.data.fromBlock.toString()}–{activity.data.toBlock.toString()}.
      </p>
      <ActivityList key={`${state.address}:${permit ?? ""}`} items={items} chainItems={activity.data.items} state={state} permit={permit} config={scope.config} />
    </>
  );
}
