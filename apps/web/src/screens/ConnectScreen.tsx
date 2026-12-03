"use client";

import Link from "next/link";
import { useConnection, useConnect, useConnectors, useSwitchChain, type Connector } from "wagmi";
import { useFarm, useFarmVaults } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { AddressText, ChainLabel, EmptyState, PageHeading, Status } from "@/components/ui";
import { ReadError, Skeleton } from "@/components/VaultGate";
import { errorMessage } from "@/lib/errors";
import { chainConfigs } from "@/config/chains";

export function ConnectScreen() {
  const { config, account, demo, pickChain } = useFarm();
  const { isConnected } = useConnection();
  const { mutate: connect, isPending, error } = useConnect();
  const connectors: readonly Connector[] = useConnectors();
  const { mutate: switchChain } = useSwitchChain();
  const { list, owned } = useFarmVaults();

  return (
    <>
      <PageHeading
        eyebrow="Owner access"
        title={account ? "Your wallet" : "Connect wallet"}
        description="Your wallet owns the vault. Your Farmhand only gets the actions you grant."
      />
      <div className="flow-entry-grid">
        <section className="vault-ledger flow-connect-card ledger-form">
          <header className="vault-ledger-rail"><h2><Icon name="wallet" /> Owner wallet</h2></header>
          <div className="ledger-form-body">
            <p className="muted">Injected browser wallets only. No WalletConnect project, no custody, no keys in this app.</p>
            {account ? (
              <div className="flow-owner-ticket">
                <span className="flow-owner-ticket-mark">
                  <Icon name="check" />
                </span>
                <div>
                  <span className="small muted">{demo ? "DEMO OWNER" : "CONNECTED OWNER"}</span>
                  <strong>
                    <AddressText config={demo ? undefined : config} address={account} />
                  </strong>
                </div>
                <Status label={demo ? "Demo data" : "Connected"} kind={demo ? "info" : "success"} />
              </div>
            ) : (
              <div className="stack">
                {connectors.length === 0 && <p className="muted">No browser wallet found. Install an injected wallet extension.</p>}
                {connectors.map((c) => (
                  <button key={c.uid} type="button" className="btn btn-primary btn-block" disabled={isPending} onClick={() => connect({ connector: c, chainId: config.id as 8453 | 296 })}>
                    Connect {c.name}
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
                  <label key={c.id} className={`flow-chain-choice ${c.id === config.id ? "selected" : ""} ${demo && c.id !== config.id ? "disabled" : ""}`}>
                    <input
                      className="sr-only"
                      type="radio"
                      name="ff-network"
                      value={c.id}
                      checked={c.id === config.id}
                      disabled={demo}
                      onChange={() => {
                        pickChain(c.id);
                        if (isConnected) switchChain({ chainId: c.id as 8453 | 296 });
                      }}
                    />
                    <span className="flow-chain-choice-content">
                      <ChainLabel name={c.name} testnet={c.testnet} />
                      <span className="flow-chain-description">
                        Chain ID {c.id} · {c.factory ? "factory configured" : "no factory configured yet"}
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
          {account && owned.error ? (
            <ReadError title="Could not find your fields" retrying={owned.isFetching} onRetry={() => void owned.refetch()}>{errorMessage(owned.error)}</ReadError>
          ) : account && owned.isLoading ? <Skeleton label="Finding your fields" /> : (
            <EmptyState
              eyebrow={list.length ? "Your fields" : "First-time owner"}
              title={list.length ? `${list.length} field(s) on ${config.name}.` : "A field of your own."}
              description={
                list.length
                  ? "Open the farm map to inspect balances, grants and executions remaining."
                  : "No vaults yet. Create your own field, then choose a Farmhand and set the fences."
              }
              actions={
                <>
                  {list.length ? (
                    <Link className="btn btn-primary" href="/farm">
                      Open the farm map
                    </Link>
                  ) : (
                    <Link className={`btn btn-primary ${account ? "" : "ff-disabled"}`} href="/deploy" aria-disabled={!account}>
                      Create your field
                    </Link>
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
