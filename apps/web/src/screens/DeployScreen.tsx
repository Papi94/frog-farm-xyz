"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { getAddress, isAddress, parseEventLogs, type Address } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultAbi, frogVaultFactoryAbi } from "@/abi";
import { useFarm, vaultHref } from "@/components/FarmContext";
import { OwnerTxDialog } from "@/components/OwnerTxDialog";
import { Icon } from "@/components/icons";
import { AddressText, Authority, ChainLabel, Kv, Notice, PageHeading, Stepper } from "@/components/ui";
import { verifyVaultOrigin } from "@/lib/chainReads";
import { errorMessage } from "@/lib/errors";
import { createVaultRequest } from "@/lib/createVault";
import type { TxOutcome } from "@/lib/tx";
import { useWatchedVaults } from "@/lib/hooks";

export function DeployScreen() {
  const { config, account, canSign } = useFarm();
  const router = useRouter();
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: config.id });
  const [review, setReview] = useState<{ chain: number; request: ReturnType<typeof createVaultRequest> }>();
  const watched = useWatchedVaults(config.id, account);
  const [manual, setManual] = useState("");
  const [checking, setChecking] = useState(false);
  const [addError, setAddError] = useState<string>();
  const [createdField, setCreatedField] = useState<{ address: Address; chainId: number; owner: Address }>();
  const createdHere = createdField && createdField.chainId === config.id && createdField.owner === account ? createdField.address : undefined;

  const open = (vault: Address) => router.push(vaultHref("/vault", vault));

  const create = () => {
    if (!config.factory || !account || !canSign || createdHere) return;
    setCreatedField(undefined);
    setReview({ chain: config.id, request: createVaultRequest(config.factory, account) });
  };
  const recordCreation = (outcome: TxOutcome, factory: Address, owner: Address, chainId: number) => {
    if (outcome.kind !== "confirmed") return;
    const [created] = parseEventLogs({ abi: frogVaultFactoryAbi, eventName: "VaultCreated", logs: outcome.receipt.logs }).filter(
      (l) => l.address.toLowerCase() === factory.toLowerCase() && l.args.owner.toLowerCase() === owner.toLowerCase(),
    );
    if (created) {
      watched.add(created.args.vault);
      setCreatedField({ address: created.args.vault, chainId, owner });
    }
  };

  // A vault added by address is accepted only when the configured factory's VaultCreated event names it.
  const add = async () => {
    setAddError(undefined);
    const text = manual.trim();
    if (!isAddress(text, { strict: false })) return setAddError("Enter a vault address.");
    const vault = getAddress(text);
    if (!client || !account || !config.factory) return;
    setChecking(true);
    try {
      const origin = await verifyVaultOrigin(client, config, vault);
      if (origin.status !== "verified") return setAddError(origin.reason);
      const owner = await client.readContract({ address: vault, abi: frogVaultAbi, functionName: "owner" });
      if (owner.toLowerCase() !== account.toLowerCase()) return setAddError("This vault belongs to another wallet.");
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
      <PageHeading eyebrow="Plant a new field" title="Create a farm" description="A field on the map. A vault you own on-chain." />
      <Stepper current={0} labels={["Configure", "Review", "Sign & create"]} />
      <div className="flow-two-columns">
        <section className="vault-ledger ledger-form">
          <header className="vault-ledger-rail">
            <h2><Icon name="field" /> Field registration</h2>
            <ChainLabel name={config.name} testnet={config.testnet} />
          </header>
          <div className="stack ledger-form-body">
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
            <div className="flow-form-submit">
              <p>
                <Icon name="eye" /> Review the exact factory call before signing.
              </p>
              <button type="button" className="btn btn-primary" onClick={create} disabled={!canSign || !config.factory || Boolean(createdHere)}>
                Create vault on {config.name}
              </button>
            </div>
            {review && review.chain === config.id && review.request.to === config.factory && review.request.account === account && (
              <OwnerTxDialog
                title="Review farm creation"
                receiptTitle="Create vault"
                rows={[
                  ["Factory", <AddressText key="factory" config={config} address={review.request.to} full />],
                  ["Function", "createVault(owner)"],
                  ["Owner", <AddressText key="owner" config={config} address={review.request.account} full />],
                ]}
                config={config}
                account={review.request.account}
                to={review.request.to}
                data={review.request.data}
                canSign={canSign}
                send={() => writeContract(wagmiConfig, {
                  chainId: config.id, account: review.request.account, address: review.request.to,
                  abi: frogVaultFactoryAbi, functionName: "createVault", args: [review.request.account],
                })}
                onClose={() => setReview(undefined)}
                onSubmitted={(outcome) => recordCreation(outcome, review.request.to, review.request.account, review.chain)}
                keepOpenWhileBusy
              />
            )}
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
          <section className="vault-ledger ledger-form">
            <header className="vault-ledger-rail"><h2><Icon name="search" /> Add an existing vault</h2></header>
            <div className="ledger-form-body">
              <p className="small muted">
                Vaults outside the scan window can be added by address. The app checks the factory&apos;s VaultCreated event and verifies that your wallet owns the vault.
              </p>
              <label className="field">
                <span>Vault address</span>
                <input value={manual} placeholder="0x…" onChange={(e) => setManual(e.target.value)} />
              </label>
              <button type="button" className="btn btn-secondary" onClick={add} disabled={checking || !config.factory || !account}>
                {checking ? "Checking the factory…" : "Verify and add"}
              </button>
              {addError && <Notice kind="danger">{addError}</Notice>}
            </div>
          </section>
        </aside>
      </div>
    </>
  );
}
