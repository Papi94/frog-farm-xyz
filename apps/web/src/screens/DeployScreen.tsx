"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { getAddress, isAddress, parseEventLogs, type Address } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultFactoryAbi } from "@/abi";
import { useFarm, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { AddressText, Authority, ChainLabel, Kv, Notice, PageHeading, Stepper, TxStatus } from "@/components/ui";
import { verifyVaultOrigin } from "@/lib/chainReads";
import { errorMessage } from "@/lib/errors";
import { useTx, useWatchedVaults } from "@/lib/hooks";

const NAME_KEY = (chainId: number, vault: Address) => `frogfarm:name:${chainId}:${vault.toLowerCase()}`;

export function DeployScreen() {
  const { config, account, canSign, demo } = useFarm();
  const router = useRouter();
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: config.id });
  const tx = useTx();
  const watched = useWatchedVaults(config.id, account);
  const [name, setName] = useState("Meadow Field");
  const [manual, setManual] = useState("");
  const [checking, setChecking] = useState(false);
  const [addError, setAddError] = useState<string>();
  const [createdField, setCreatedField] = useState<{ address: Address; chainId: number; owner: Address }>();
  const createdHere = createdField && createdField.chainId === config.id && createdField.owner === account ? createdField.address : undefined;

  const open = (vault: Address, fieldName?: string) => {
    if (fieldName?.trim()) window.localStorage.setItem(NAME_KEY(config.id, vault), fieldName.trim().slice(0, 40));
    router.push(vaultHref("/vault", vault));
  };

  const create = async () => {
    if (!config.factory || !account || !canSign || createdHere) return;
    setCreatedField(undefined);
    const factory = config.factory;
    const outcome = await tx.run(config.id, () =>
      writeContract(wagmiConfig, { chainId: config.id, address: factory, abi: frogVaultFactoryAbi, functionName: "createVault", args: [account] }),
    );
    if (outcome.kind !== "confirmed") return;
    const [created] = parseEventLogs({ abi: frogVaultFactoryAbi, eventName: "VaultCreated", logs: outcome.receipt.logs }).filter(
      (l) => l.address.toLowerCase() === factory.toLowerCase(),
    );
    if (created) {
      watched.add(created.args.vault);
      if (name.trim()) window.localStorage.setItem(NAME_KEY(config.id, created.args.vault), name.trim().slice(0, 40));
      setCreatedField({ address: created.args.vault, chainId: config.id, owner: account });
    }
  };

  // A vault added by address is accepted only when the configured factory's VaultCreated event names it.
  const add = async () => {
    setAddError(undefined);
    const text = manual.trim();
    if (!isAddress(text, { strict: false })) return setAddError("Enter a vault address.");
    const vault = getAddress(text);
    if (!client) return;
    setChecking(true);
    try {
      const origin = await verifyVaultOrigin(client, config, vault);
      if (origin.status !== "verified") return setAddError(origin.reason);
      watched.add(vault);
      setManual("");
      open(vault);
    } catch (e) {
      setAddError(`Could not check the vault: ${errorMessage(e)}`);
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      <PageHeading eyebrow="Plant a new field" title="Create your field" description="A field on the map. A vault you own on-chain." />
      <Stepper current={0} labels={["Configure", "Review", "Sign & create"]} />
      <div className="flow-two-columns">
        <section className="card flow-form-sheet">
          <div className="flow-form-kicker">
            <Icon name="leaf" /> FIELD REGISTRATION
          </div>
          <div className="card-head">
            <h2>A name. A network. Your keys.</h2>
            <ChainLabel name={config.name} testnet={config.testnet} />
          </div>
          <div className="stack">
            <label className="field">
              <span>Field name</span>
              <input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
              <small>A display name for your farm map, kept in this browser. Vaults have no on-chain name.</small>
            </label>
            <label className="field">
              <span>Vault owner</span>
              <input className="mono" value={account ?? "Connect a wallet"} readOnly />
              <small>Only this owner controls withdrawals, adapters, the token whitelist, grants and revocation.</small>
            </label>
            <details className="flow-envelope" open>
              <summary>
                <Icon name="layers" /> {config.name} deployment record
              </summary>
              <div className="ff-advanced">
                <Kv
                  rows={[
                    ["Chain ID", String(config.id)],
                    ["Factory", config.factory ? <AddressText key="f" config={config} address={config.factory} /> : "Not configured"],
                    ["Function", "createVault(owner)"],
                    ["Sequencer uptime feed", config.sequencerUptimeFeed ? <AddressText key="s" config={config} address={config.sequencerUptimeFeed} /> : "None on this chain"],
                    ["Adapters at creation", "None enabled"],
                    ["Grants at creation", "None"],
                    ["Starting balance", "Empty"],
                  ]}
                />
              </div>
            </details>
            {demo && <Notice kind="info">Demo data: no vault is deployed. The sample farm already has four fields.</Notice>}
            {!config.factory && !demo && <Notice kind="warning">No factory is configured for {config.name}. Set it in the environment (see .env.example).</Notice>}
            <div className="flow-form-submit">
              <p>
                <Icon name="eye" /> Your wallet shows the exact factory call before signing.
              </p>
              <button type="button" className="btn btn-primary" onClick={create} disabled={!canSign || !config.factory || tx.busy || Boolean(createdHere)}>
                Create vault on {config.name}
              </button>
            </div>
            {(!createdField || createdHere) && <TxStatus config={config} state={tx.state} />}
            {createdHere && (
              <div className="actions">
                <Link className="btn btn-primary" href={vaultHref("/permissions", createdHere)}>Hire your first Farmhand</Link>
                <Link className="text-link" href={vaultHref("/vault", createdHere)}>Inspect vault</Link>
              </div>
            )}
          </div>
        </section>
        <aside className="stack">
          <Authority title="The keys stay with you." description="The factory keeps no control over the vault. An operator cannot withdraw, enable adapters, grant itself more, or revoke you." />
          <section className="card flow-form-sheet">
            <div className="flow-form-kicker">
              <Icon name="search" /> ADD AN EXISTING VAULT
            </div>
            <h3>Already planted?</h3>
            <p className="small muted">
              Vaults outside the scan window can be added by address. The app checks the configured factory&apos;s VaultCreated event first, so
              look-alike contracts are refused.
            </p>
            <label className="field">
              <span>Vault address</span>
              <input value={manual} placeholder="0x…" onChange={(e) => setManual(e.target.value)} />
            </label>
            <button type="button" className="btn btn-secondary" onClick={add} disabled={checking || demo || !account}>
              {checking ? "Checking the factory…" : "Verify and add"}
            </button>
            {addError && <Notice kind="danger">{addError}</Notice>}
          </section>
        </aside>
      </div>
    </>
  );
}
