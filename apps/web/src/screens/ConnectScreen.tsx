"use client";

import Link from "next/link";
import { useAccount, useConnect, useSwitchChain } from "wagmi";
import { useFarm, useFarmVaults } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { AddressText, ChainLabel, EmptyState, PageHeading, Status } from "@/components/ui";
import { chainConfigs } from "@/config/chains";

export function ConnectScreen() {
  const { config, account, demo, pickChain } = useFarm();
  const { isConnected } = useAccount();
  const { connect, connectors, isPending, error } = useConnect();
  const { switchChain } = useSwitchChain();
  const { list } = useFarmVaults();

  return (
    <>
      <PageHeading
        eyebrow="Welcome to the farm"
        title={account ? "Your farm awaits." : "A familiar face. Your own farm."}
        description="Your wallet owns the vault. Your Farmhand only gets the actions you grant."
      />
      <div className="flow-entry-grid">
        <section className="card flow-connect-card flow-form-sheet">
          <div className="flow-form-kicker">
            <Icon name="wallet" /> THE OWNER&apos;S WALLET
          </div>
          <h2>{account ? "Welcome home, farmer." : "Make yourself at home."}</h2>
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
                  <span className="flow-choice-check" aria-hidden="true">
                    <Icon name="check" />
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <p className="small muted">Base and Hedera share the vault&apos;s permission logic; deployments and tokens are configured per chain.</p>
        </section>
        <div className="flow-entry-empty">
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
                    Create your first vault
                  </Link>
                )}
                <Link className="btn btn-secondary" href="/farmhands">
                  Meet the Farmhands
                </Link>
              </>
            }
          />
        </div>
      </div>
    </>
  );
}
