"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Address } from "viem";
import { useConfig, useSwitchChain } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultAbi } from "@/abi";
import { art } from "@/art/manifest";
import { ActivityList } from "@/components/ActivityList";
import { CurrentSettingsNotice } from "@/components/CurrentSettingsNotice";
import { DepositForm, needsDepositTokens } from "@/components/DepositForm";
import { FaucetCard, useLowGasContext } from "@/components/FaucetCard";
import { vaultHref } from "@/components/FarmContext";
import { GrantCard } from "@/components/GrantCard";
import { fieldHasUnprotectedPermit, permitHref } from "@/components/GrantPermit";
import { GrantReplacement } from "@/components/GrantReplacement";
import { Icon } from "@/components/icons";
import { useAdapterToggle, useRevoke } from "@/components/ownerActions";
import { SpotArt } from "@/components/SpotArt";
import {
  AddressText,
  ChainLabel,
  EmptyState,
  Kv,
  Notice,
  OwnerNote,
  Status,
  TokenChip,
} from "@/components/ui";
import { OwnerActionNote, ReadError, Skeleton, useVaultScope, VaultGate, type VaultScope } from "@/components/VaultGate";
import { findFeed, findToken } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { useCurrentFarmhandSettings } from "@/farmhands/settings/hooks";
import { adapterLabel } from "@/lib/adapters";
import type { VaultState } from "@/lib/chainReads";
import {
  classifyEndedGrants,
  deriveVaultHostedFarmhand,
  describeCurrentSettingsState,
  formatPlanEnded,
} from "@/lib/currentSettingsState";
import { buildDepositTokenOptions } from "@/lib/depositForm";
import { deriveChainPerformance, deriveFarmhandStatus, latestJournalEntry, routeUnavailableNotice } from "@/lib/farmhandRoster";
import { FIELD_STATUS, activeGrants, fieldStatus, formatUsd, totalUsd } from "@/lib/fieldStatus";
import { formatBps, formatDuration, shortAddress } from "@/lib/format";
import { errorMessage, useActivity, useCompleteHostedGrants, useCustomDepositToken, useWalletTokenBalances } from "@/lib/hooks";
import { formatIssuedGrants, grantStatus, isLivePermit, parseGrantId } from "@/lib/policy";
import { amountText } from "@/lib/tokens";
import { useDeposit } from "@/lib/useDeposit";
import type { TokenSettingInput } from "@/lib/vaultCalls";

const TABS = [
  ["balances", "Balances"],
  ["permissions", "Permissions"],
  ["farmhand", "Farmhand"],
  ["activity", "Activity"],
] as const;
type Tab = (typeof TABS)[number][0];
type PermitAction = "pause" | "fire" | "change";

export function vaultUsdSummary(state: VaultState): { value?: number; partial: boolean; empty: boolean } {
  const usd = totalUsd(state);
  const hasNative = state.nativeBalance !== undefined && state.nativeBalance > 0n;
  const empty = state.tokens.length > 0 && state.tokens.every((t) => t.balance === 0n) && !hasNative;
  if (usd.value !== undefined) return { value: usd.value, partial: usd.partial || hasNative, empty };
  if (!usd.partial && empty) return { value: 0, partial: false, empty: true };
  return { value: undefined, partial: usd.partial || hasNative, empty };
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
        ← Back to your vaults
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
  const active = activeGrants(state);
  const ended = classifyEndedGrants(state.grants, state.nowSeconds);
  const hasActiveHosted = Boolean(
    scope.config.farmhandOperator &&
      active.some((g) => g.operator.toLowerCase() === scope.config.farmhandOperator!.toLowerCase()),
  );
  const statusBadge =
    status === "active" && scope.config.routeUnavailable
      ? ({ label: "Can't trade here", kind: "warning" } as const)
      : status === "active" && scope.config.testnet && hasActiveHosted
        ? ({ label: "Waiting to start", kind: "info" } as const)
        : ended.kind === "expired"
          ? ({ label: formatPlanEnded(ended.endedAt), kind: "warning" } as const)
          : FIELD_STATUS[status];
  const unavailableNotice = routeUnavailableNotice(scope.config);
  return (
    <>
      <header className="barn-hero-card">
        <div className="barn-hero-rail">
          <div className="barn-hero-id">
            <span className="barn-kicker">
              <Icon name="barn" /> YOUR VAULT
            </span>
            <h1>{scope.name}</h1>
            <p className="barn-hero-caption">Your vault holds the tokens your Farmhands may trade. Only you can withdraw.</p>
          </div>
          <div className="read-permit-badges">
            <ChainLabel name={scope.config.name} testnet={scope.config.testnet} />
            <Status {...statusBadge} />
            {fieldHasUnprotectedPermit(state) && <Status label="Price check off" kind="danger" />}
          </div>
        </div>

        <div className="barn-hero-body">
          <div className="barn-hero-chest">
            <SpotArt asset={art.vaultBarnChest} className="barn-chest-art" />
            <div>
              <small className="barn-balance-label">Vault balance</small>
              <strong className="barn-hero-value">{usd.value !== undefined ? formatUsd(usd.value) : "-"}</strong>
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
                title="Deposit tokens into your vault"
                onClick={onStock}
              >
                <Icon name="sprout" /> Deposit
              </button>
              <Link
                className="game-btn game-btn-wood game-btn-sm"
                title="Withdraw tokens back to your wallet"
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

      {unavailableNotice && <Notice kind="warning">{unavailableNotice}</Notice>}
      {status === "paused" && (
        <Notice kind="warning">The swap adapter for these active permissions is switched off. Enable it under Swap adapters before trades can run.</Notice>
      )}
      {status === "revoked" && (
        <Notice kind="danger">
          Farmhand permissions are revoked. Every later trade under them is blocked on-chain. Your tokens are in your vault. Only your wallet can withdraw.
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
  const { config, account, canSign, verified, isOwner, ownerActions } = scope;
  const wagmiConfig = useConfig();
  const { mutate: switchChain } = useSwitchChain();
  const { prepare, simulate, send } = useDeposit(config, state.address, account, ownerActions);
  const allowToken = useCallback(
    (setting: TokenSettingInput) =>
      writeContract(wagmiConfig, {
        chainId: config.id,
        address: state.address,
        abi: frogVaultAbi,
        functionName: "setTokens",
        args: [[setting]],
      }),
    [wagmiConfig, config.id, state.address],
  );
  const [customAddress, setCustomAddress] = useState("");
  const depositableAddresses = useMemo(() => {
    const seen = new Set<string>();
    const addrs: Address[] = [];
    for (const t of config.tokens) {
      const k = t.address.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        addrs.push(t.address);
      }
    }
    for (const t of state.tokens) {
      const k = t.address.toLowerCase();
      if (t.config.allowed && t.decimals !== undefined && !seen.has(k)) {
        seen.add(k);
        addrs.push(t.address);
      }
    }
    return addrs;
  }, [config.tokens, state.tokens]);
  const walletBalances = useWalletTokenBalances(config, account, depositableAddresses);
  const customQuery = useCustomDepositToken(config, state.address, account, customAddress);
  const depositTokens = useMemo(
    () => buildDepositTokenOptions(state.tokens, walletBalances.data, config.tokens),
    [state.tokens, walletBalances.data, config.tokens],
  );
  const hasActiveFarmhand = activeGrants(state).length > 0;
  const walletNeedsTokens = needsDepositTokens(config, depositTokens, account);
  const { lowGas, balanceLabel, refetch: refetchNativeBalance } = useLowGasContext(config, account);
  const showInlineFaucet = walletNeedsTokens || lowGas;
  const lowGasNote = lowGas && balanceLabel
    ? `Your wallet has ${balanceLabel}. Get test funds for gas and demo tokens.`
    : undefined;

  const refresh = useCallback(() => {
    void scope.state.refetch();
    void walletBalances.refetch();
    refetchNativeBalance();
    if (customAddress.trim()) void customQuery.refetch();
  }, [scope.state, walletBalances, refetchNativeBalance, customQuery, customAddress]);

  return (
    <>
      {!showInlineFaucet && <FaucetCard variant="card" onClaimed={refresh} />}
      <DepositForm
        config={config}
        vault={state.address}
        vaultName={scope.name}
        vaultOwner={state.owner}
        account={account}
        onChain={canSign}
        verified={verified}
        isOwner={isOwner}
        hasActiveFarmhand={hasActiveFarmhand}
        tokens={depositTokens}
        walletBalancesLoading={walletBalances.isLoading}
        customAddress={customAddress}
        onCustomAddressChange={setCustomAddress}
        customToken={customQuery.data ?? null}
        customLoading={customQuery.isFetching}
        customError={customQuery.error ? errorMessage(customQuery.error) : undefined}
        prepare={prepare}
        simulate={simulate}
        send={send}
        onAllowToken={allowToken}
        onConfirmed={refresh}
        onRefresh={refresh}
        onSwitchChain={() => switchChain({ chainId: config.id as SupportedChainId })}
        faucetSlot={showInlineFaucet ? <FaucetCard variant="inline" contextNote={lowGasNote} onClaimed={refresh} /> : undefined}
        forceFaucetSlot={lowGas}
        sectionRef={sectionRef}
      />
    </>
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
          USD figures come from each token&apos;s live Chainlink feed when fresh. Real swaps are protected by the vault&apos;s on-chain price check.
        </p>
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <span className="eyebrow">PRICE CHECK RULES</span>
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
                <th>Price check</th>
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
                        <Status label="Price check off" kind="danger" />
                      ) : (
                        <Status label="Price check on" kind="success" />
                      )}
                    </td>
                    <td>{c.allowed && !c.oracleCheckDisabled ? findFeed(scope.config, c.feed)?.description ?? shortAddress(c.feed) : "-"}</td>
                    <td>{c.allowed ? formatBps(c.maxSpreadBps) : "-"}</td>
                    <td>{c.allowed ? formatDuration(c.maxStaleness) : "-"}</td>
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
        <h3>Swap adapters</h3>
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
                title="Permanently revoke this permission on-chain"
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
          Showing the newest permits. {state.omittedGrants.toString()} older {state.omittedGrants === 1n ? "permit is" : "permits are"} not listed here.{" "}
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
            <h3>{activeList.length > 0 ? `Retired permits · ${retiredList.length}` : "Retired permits · archived"}</h3>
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
  const activityQuery = useActivity(scope.config, state.address);
  const activity = activityQuery.data?.items ?? [];
  const completeHosted = useCompleteHostedGrants(scope.config, state);
  const currentSettingsQuery = useCurrentFarmhandSettings(scope.config, state.address, { activity });
  const currentSettingsState = describeCurrentSettingsState(scope.config, currentSettingsQuery);
  const liveStatus = deriveFarmhandStatus({ config: scope.config, state, activity });
  const perf = deriveChainPerformance({ config: scope.config, state, activity });
  const journal = latestJournalEntry({ config: scope.config, state, activity });
  const hostedFarmhand = deriveVaultHostedFarmhand({
    config: scope.config,
    state: { grants: completeHosted.grants, nowSeconds: completeHosted.nowSeconds },
    settingsState: currentSettingsState,
    pose: liveStatus.pose,
  });
  const stopHosted = useRevoke(scope, state, {
    pause: true,
    farmhandLabel: hostedFarmhand.status === "active" ? hostedFarmhand.identity.name : undefined,
    onConfirmed: () => {
      void completeHosted.refetch();
      void currentSettingsQuery.refetch();
      void activityQuery.refetch();
    },
  });
  const unavailableNotice = routeUnavailableNotice(scope.config);

  if (state.grants.length === 0) {
    return (
      <div className="stack">
        {unavailableNotice && <Notice kind="warning">{unavailableNotice}</Notice>}
        <EmptyState
          eyebrow="Your Farmhands"
          title="No Farmhand hired yet."
          description="Hire a Farmhand or grant permissions to your own agent when you are ready."
          actions={
            <Link className="game-btn game-btn-gold" href={vaultHref("/permissions", scope.vault)}>
              Hire a Farmhand
            </Link>
          }
        />
      </div>
    );
  }

  const liveAll = state.grants.filter((g) => isLivePermit(g, state.nowSeconds));
  const hasActiveHosted = hostedFarmhand.status === "active";
  const activeOperators = [
    ...new Set([
      ...liveAll.map((g) => g.operator),
      ...(hasActiveHosted ? hostedFarmhand.activeGrants.map((g) => g.operator) : []),
    ]),
  ];
  const endedAll = classifyEndedGrants(state.grants, state.nowSeconds);
  const noLiveGrants = !hasActiveHosted && liveAll.length === 0;
  const isExpired = noLiveGrants && (hostedFarmhand.status === "expired" || endedAll.kind === "expired");
  const isStopped = noLiveGrants && !isExpired;
  const expiredLabel =
    hostedFarmhand.status === "expired"
      ? formatPlanEnded(hostedFarmhand.endedAt)
      : endedAll.kind === "expired"
        ? formatPlanEnded(endedAll.endedAt)
        : "Plan ended";
  const characterArt = isExpired
    ? art.fieldRest
    : isStopped
      ? art.permissionGate
      : hasActiveHosted
        ? hostedFarmhand.identity.art
        : art.customAgentFarmhand;
  const characterName = noLiveGrants
    ? undefined
    : hasActiveHosted
      ? hostedFarmhand.identity.name
      : "Outside agent";

  return (
    <div className="stack">
      {unavailableNotice && <Notice kind="warning">{unavailableNotice}</Notice>}
      {!completeHosted.complete && scope.config.farmhandOperator && (
        <Notice kind={completeHosted.error ? "danger" : "info"}>
          <div className="current-settings-retry">
            <span>
              {completeHosted.error
                ? `Couldn't read older permissions on this vault: ${completeHosted.error}. Retry before stopping.`
                : "Checking older permissions on this vault before stopping…"}
            </span>
            {completeHosted.error && (
              <button
                type="button"
                className="btn btn-secondary btn-small"
                disabled={completeHosted.fetching}
                onClick={() => void completeHosted.refetch()}
              >
                {completeHosted.fetching ? "Checking…" : "Try again"}
              </button>
            )}
          </div>
        </Notice>
      )}
      {hasActiveHosted && (
        <CurrentSettingsNotice
          state={currentSettingsState}
          retrying={currentSettingsQuery.isFetching}
          onRetry={() => void currentSettingsQuery.refetch()}
          context="status"
        />
      )}
      <section className="fh-glance-card" aria-label="Farmhand status">
        <div className="fh-glance-character">
          <SpotArt asset={characterArt} className="fh-glance-art" />
          <Status
            label={isExpired ? expiredLabel : liveStatus.label}
            kind={isExpired ? "warning" : liveStatus.kind}
          />
          {characterName && <strong>{characterName}</strong>}
          {activeOperators.length > 0 && (
            <small className="muted mono">{activeOperators.map((o) => shortAddress(o)).join(", ")}</small>
          )}
        </div>

        <div className="fh-glance-grid">
          <article className="fh-qa-tile">
            <span className="fh-qa-kicker">1. WHAT IS IT DOING RIGHT NOW?</span>
            <h3>{isExpired ? expiredLabel : liveStatus.label}</h3>
            <p className="muted small">
              {isExpired ? `${expiredLabel}. No Farmhand is active on this vault.` : liveStatus.sentence}
            </p>
          </article>

          <article className="fh-qa-tile">
            <span className="fh-qa-kicker">2. WHAT DID IT DO AND WHY?</span>
            <h3>{journal.title}</h3>
            <p className="muted small">{journal.summary}</p>
            <Link className="text-link small" href={`${vaultHref("/vault", state.address)}&tab=activity`}>
              Open full activity <Icon name="arrow" />
            </Link>
          </article>

          <article className="fh-qa-tile">
            <span className="fh-qa-kicker">3. HOW IS IT DOING?</span>
            <h3>{perf.headline}</h3>
            <p className="muted small">{perf.detail}</p>
          </article>

          <article className="fh-qa-tile">
            <span className="fh-qa-kicker">4. WHAT CAN I DO?</span>
            <h3>Owner controls</h3>
            <p className="muted small">
              {isExpired
                ? `${expiredLabel}. Hire a Farmhand again when you are ready, or withdraw tokens to your wallet.`
                : isStopped
                  ? "Permissions are stopped. Hire a Farmhand again when you are ready, or withdraw tokens to your wallet."
                  : "Adjust limits, stop this Farmhand permanently, or withdraw tokens to your wallet."}
            </p>
            <div className="fh-qa-actions">
              {noLiveGrants ? (
                <Link className="game-btn game-btn-gold game-btn-sm" href={vaultHref("/permissions", state.address)}>
                  Hire a Farmhand
                </Link>
              ) : (
                <>
                  <Link className="game-btn game-btn-wood game-btn-sm" href={`${vaultHref("/vault", state.address)}&tab=permissions`}>
                    Change limits
                  </Link>
                  {hasActiveHosted ? (
                    <button
                      type="button"
                      className="btn btn-danger btn-small"
                      disabled={!scope.ownerActions || !completeHosted.complete}
                      onClick={() => stopHosted.open(hostedFarmhand.activeGrants)}
                    >
                      Stop {hostedFarmhand.identity.name}
                    </button>
                  ) : (
                    <Link className="btn btn-danger btn-small" href={vaultHref("/revoke", state.address)}>
                      Revoke
                    </Link>
                  )}
                </>
              )}
              <Link className="text-link small" href={vaultHref("/withdraw", state.address)}>
                Withdraw
              </Link>
            </div>
          </article>
        </div>
      </section>

      <div className="grid-2">
        <section className="card">
          <span className="eyebrow">HOW IT DECIDES</span>
          <h3>
            {isExpired
              ? expiredLabel
              : isStopped
                ? "No Farmhand active"
                : hasActiveHosted
                  ? hostedFarmhand.identity.howItDecidesTitle
                  : "Outside operator"}
          </h3>
          <p className="muted small">
            {isExpired
              ? "Previous trading permissions on this vault expired on-chain. Hire a Farmhand when you want automated trading again."
              : isStopped
                ? "Previous trading permissions on this vault were revoked. Hire a Farmhand when you want automated trading again."
                : hasActiveHosted
                  ? hostedFarmhand.identity.howItDecidesBody
                  : "This operator address is not run by Frog Farm. Your vault still enforces every limit and Chainlink price floor on-chain."}
          </p>
          {hasActiveHosted && hostedFarmhand.identity.showWeathervaneGuide && (
            <Link className="text-link small" href={vaultHref("/configure", state.address)}>
              Read how Weathervane works <Icon name="arrow" />
            </Link>
          )}
        </section>
        <section className="card ws-permission-note">
          <span className="ws-record-seal">
            <Icon name="lock" />
          </span>
          <span className="eyebrow">VAULT-ENFORCED LIMITS</span>
          <h3>On-chain fence</h3>
          <p className="small">Signed permits cap per-trade spend, total budget, trades per window, expiry, and the Chainlink price floor on-chain.</p>
          <Link className="game-btn game-btn-wood game-btn-sm" href={`${vaultHref("/vault", state.address)}&tab=permissions`}>
            View signed permits
          </Link>
        </section>
      </div>
      {stopHosted.dialog}
    </div>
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
        On-chain vault events in blocks {activity.data.fromBlock.toString()} to {activity.data.toBlock.toString()}.
      </p>
      {activity.data.settingsReceiptsPartial && !activity.settingsReceiptsLoading && (
        <ReadError title="Some activity is missing" retrying={activity.isFetching} onRetry={() => void activity.refetch()}>
          Some hire and settings transactions could not be checked on-chain.
        </ReadError>
      )}
      <ActivityList key={`${state.address}:${permit ?? ""}`} items={items} chainItems={activity.data.items} inboundTransfersPartial={activity.data.inboundTransfersPartial} state={state} permit={permit} config={scope.config} />
    </>
  );
}
