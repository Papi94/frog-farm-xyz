"use client";

import Link from "next/link";
import { useConnection, useConnect, useConnectors, useSwitchChain, type Connector } from "wagmi";
import { useFarm, useFarmVaults } from "@/components/FarmContext";
import { CONNECT_STEPS, selectWalletConnectors, useHasLegacyEthereum } from "@/components/GameModals";
import { Icon } from "@/components/icons";
import { AddressText, ChainLabel, EmptyState, PageHeading, Status } from "@/components/ui";
import { ReadError, Skeleton } from "@/components/VaultGate";
import { errorMessage } from "@/lib/errors";
import type { SupportedChainId } from "@/config/wagmi";
import { chainConfigs } from "@/config/chains";

export function ConnectScreen() {
  const { config, account, pickChain } = useFarm();
  const { isConnected } = useConnection();
  const { mutate: connect, isPending, error } = useConnect();
  const rawConnectors: readonly Connector[] = useConnectors();
  const hasLegacyInjected = useHasLegacyEthereum();
  const connectors = selectWalletConnectors(rawConnectors, { hasLegacyInjected });
  const { mutate: switchChain } = useSwitchChain();
  const { list, owned, checkingRemembered } = useFarmVaults();
  const partial = owned.data?.partial === true;

  return (
    <>
      <PageHeading
        eyebrow="Owner access"
        title={account ? "Your wallet" : "Connect your wallet"}
        description="Your wallet owns your vault. Your Farmhand only gets the permissions you sign."
      />
      <ol
        aria-label="Getting started steps"
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "8px 18px",
          listStyle: "none",
          margin: "0 0 18px",
          padding: "10px 14px",
          borderRadius: "12px",
          border: "1.5px solid var(--line)",
          background: "var(--ff-linen)",
          fontSize: "0.86rem",
          fontWeight: 700,
        }}
      >
        {CONNECT_STEPS.map((label, index) => (
          <li key={label} style={{ margin: 0 }}>
            {index + 1}. {label}
          </li>
        ))}
      </ol>
      <div className="flow-entry-grid">
        <section className="vault-ledger flow-connect-card ledger-form">
          <header className="vault-ledger-rail"><h2><Icon name="wallet" /> Owner wallet</h2></header>
          <div className="ledger-form-body">
            <p className="muted">Browser wallets only. Frog Farm never holds your keys or funds.</p>
            {account ? (
              <div className="flow-owner-ticket">
                <span className="flow-owner-ticket-mark">
                  <Icon name="check" />
                </span>
                <div>
                  <span className="small muted">CONNECTED OWNER</span>
                  <strong>
                    <AddressText config={config} address={account} />
                  </strong>
                </div>
                <Status label="Connected" kind="success" />
              </div>
            ) : (
              <div className="stack">
                {connectors.length === 0 && (
                  <p className="muted">No browser wallet found. Install MetaMask, Rabby, or Coinbase Wallet and reload.</p>
                )}
                {connectors.map(({ connector, displayName }) => (
                  <button
                    key={connector.uid}
                    type="button"
                    className="btn btn-primary btn-block"
                    disabled={isPending}
                    onClick={() => connect({ connector, chainId: config.factory ? (config.id as SupportedChainId) : undefined })}
                  >
                    {isPending ? `Connecting ${displayName}…` : `Connect ${displayName}`}
                  </button>
                ))}
                {error && <p className="flow-inline-error">{error.message}</p>}
              </div>
            )}
            <hr className="divider" />
            <fieldset className="flow-chain-picker">
              <legend>Network</legend>
              <div className="flow-chain-grid">
                {chainConfigs.map((c) => (
                  <label key={c.id} className={`flow-chain-choice ${c.id === config.id ? "selected" : ""}`}>
                    <input
                      className="sr-only"
                      type="radio"
                      name="ff-network"
                      value={c.id}
                      checked={c.id === config.id}
                      onChange={() => {
                        pickChain(c.id);
                        if (isConnected && c.factory) switchChain({ chainId: c.id as SupportedChainId });
                      }}
                    />
                    <span className="flow-chain-choice-content">
                      <ChainLabel name={c.name} testnet={c.testnet} />
                      <span className="flow-chain-description">
                        Chain ID {c.id} · {c.factory ? "Vaults available" : "Not deployed yet"}
                      </span>
                    </span>
                    {c.id === config.id && (
                      <span className="flow-choice-check" aria-hidden="true"><Icon name="check" /></span>
                    )}
                  </label>
                ))}
              </div>
            </fieldset>
            <p className="small muted">Base and Hedera share the vault&apos;s permission logic; deployments and tokens are configured per chain.</p>
          </div>
        </section>
        <div className="flow-entry-empty">
          {!config.factory ? (
            <EmptyState
              title={`Not deployed on ${config.name} yet`}
              description="Switch to a live testnet to create a vault and try on-chain permissions."
              actions={
                <>
                  {chainConfigs.filter((c) => Boolean(c.factory)).map((live) => (
                    <button
                      key={live.id}
                      type="button"
                      className="btn btn-primary"
                      onClick={() => {
                        pickChain(live.id);
                        if (isConnected) switchChain({ chainId: live.id as SupportedChainId });
                      }}
                    >
                      Use {live.name}
                    </button>
                  ))}
                </>
              }
            />
          ) : account && owned.error ? (
            <ReadError title="Could not find your vaults" retrying={owned.isFetching} onRetry={() => void owned.refetch()}>{errorMessage(owned.error)}</ReadError>
          ) : account && (owned.isLoading || checkingRemembered) ? <Skeleton label="Finding your vaults" /> : (
            <EmptyState
              eyebrow="Your vaults"
              title={list.length ? `${list.length} ${list.length === 1 ? "vault" : "vaults"}${partial ? " found" : ""} on ${config.name}`
                : partial ? "No vaults found in the scanned blocks" : account ? "Create your first vault" : "Connect to see your vaults"}
              description={
                partial ? "Vault discovery covered recent blocks. Older vaults may be missing."
                  : list.length
                  ? "Open your vaults to inspect balances, trading permissions, and remaining trades."
                  : account ? "Create a vault to get started." : "Connect your wallet to look up the vaults you own."
              }
              actions={
                <>
                  {list.length ? (
                    <Link className="btn btn-primary" href="/">
                      View your vaults
                    </Link>
                  ) : account && (
                    <Link className="btn btn-primary" href="/deploy">{partial ? "Create a vault" : "Create your first vault"}</Link>
                  )}
                  <Link className="btn btn-secondary" href="/farmhands">
                    Meet the Farmhands
                  </Link>
                </>
              }
            />
          )}
        </div>
      </div>
    </>
  );
}
