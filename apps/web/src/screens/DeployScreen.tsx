"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { getAddress, isAddress, parseEventLogs, type Address } from "viem";
import { useConfig, useConnection, usePublicClient, useSwitchChain } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultAbi, frogVaultFactoryAbi } from "@/abi";
import { art } from "@/art/manifest";
import { useFarm, vaultHref } from "@/components/FarmContext";
import { ConnectWalletModal, PlantProgressStepper } from "@/components/GameModals";
import { Icon } from "@/components/icons";
import { OwnerTxDialog } from "@/components/OwnerTxDialog";
import { SpotArt } from "@/components/SpotArt";
import { AddressText, Authority, ChainLabel, Kv, Notice, PageHeading } from "@/components/ui";
import { chainConfigs } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { verifyVaultOrigin } from "@/lib/chainReads";
import { errorMessage } from "@/lib/errors";
import { createVaultRequest } from "@/lib/createVault";
import type { TxOutcome } from "@/lib/tx";
import { useWatchedVaults } from "@/lib/hooks";

export function DeployScreen() {
  const { config, account, canSign, pickChain } = useFarm();
  const { isConnected } = useConnection();
  const { mutate: switchChain } = useSwitchChain();
  const router = useRouter();
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: config.id });
  const [review, setReview] = useState<{ chain: number; request: ReturnType<typeof createVaultRequest> }>();
  const watched = useWatchedVaults(config.id, account);

  const [manual, setManual] = useState("");
  const [checking, setChecking] = useState(false);
  const [addError, setAddError] = useState<string>();
  const [connectOpen, setConnectOpen] = useState(false);
  const [createdField, setCreatedField] = useState<{ address: Address; chainId: number; owner: Address }>();
  const createdHere = createdField && createdField.chainId === config.id && createdField.owner === account ? createdField.address : undefined;

  const liveChains = chainConfigs.filter((c) => Boolean(c.factory));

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

  // A vault added by address is accepted only when the configured factory created it and the connected wallet owns it.
  const add = async () => {
    setAddError(undefined);
    const text = manual.trim();
    if (!isAddress(text, { strict: false })) return setAddError("Enter a valid 0x vault address.");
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
      router.push(vaultHref("/vault", vault));
    } catch (e) {
      setAddError(`Could not check the vault: ${errorMessage(e)}`);
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      <PageHeading
        eyebrow="Create vault · Plant a farm"
        title="Create a vault"
        description="Your farm is your own personal smart-contract vault on-chain. Only your wallet can deposit, withdraw, or grant trading permissions."
      />
      <div className="flow-two-columns">
        <section className="vault-ledger ledger-form">
          <header className="vault-ledger-rail">
            <h2>
              <Icon name="sprout" /> New vault deed
            </h2>
            <ChainLabel name={config.name} testnet={config.testnet} />
          </header>
          <div className="stack ledger-form-body">
            <PlantProgressStepper status={createdHere ? "confirmed" : review ? "signing" : "idle"} planted={Boolean(createdHere)} />
            <div className="game-modal-intro">
              <SpotArt asset={art.seedSatchel} className="game-modal-satchel" />
              <p className="game-modal-lead">
                {createdHere
                  ? `Your new FrogVault is live on ${config.name}. Next, view it in your farms, deposit tokens into your vault, or set Farmhand permissions.`
                  : "Your vault starts empty, with no swap adapters enabled and no Farmhands hired. Every vault is identified cleanly by its address and network."}
              </p>
            </div>

            {!config.factory && (
              <Notice kind="warning">
                <strong>Not deployed on {config.name} yet.</strong> Switch to a live testnet to plant a real farm on-chain.
                {liveChains.length > 0 && (
                  <div className="game-inline-switches">
                    {liveChains.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className="game-btn game-btn-wood game-btn-sm"
                        onClick={() => {
                          pickChain(c.id);
                          if (isConnected) switchChain({ chainId: c.id as SupportedChainId });
                        }}
                      >
                        Switch to {c.name}
                      </button>
                    ))}
                  </div>
                )}
              </Notice>
            )}

            <details className="game-fine-print">
              <summary>
                <Icon name="eye" /> Read the fine print ({config.name} deployment record)
              </summary>
              <div className="game-fine-print-body">
                <Kv
                  rows={[
                    ["Owner wallet", account ? <AddressText key="o" config={config} address={account} /> : "Connect a wallet"],
                    ["Chain ID", String(config.id)],
                    ["Factory", config.factory ? <AddressText key="f" config={config} address={config.factory} /> : "Not deployed yet"],
                    ["Function", "createVault(owner)"],
                    ["Sequencer uptime feed", config.sequencerUptimeFeed ? <AddressText key="s" config={config} address={config.sequencerUptimeFeed} /> : "None on this network"],
                    ["Starting state", "Empty · 0 adapters · 0 permits"],
                  ]}
                />
              </div>
            </details>

            <div className="flow-form-submit">
              <p>
                <Icon name="eye" /> Review the exact factory call before signing.
              </p>
              {!account ? (
                <button type="button" className="game-btn game-btn-gold" onClick={() => setConnectOpen(true)}>
                  <Icon name="wallet" /> Connect wallet first
                </button>
              ) : !canSign && config.factory ? (
                <button
                  type="button"
                  className="game-btn game-btn-gold"
                  onClick={() => switchChain({ chainId: config.id as SupportedChainId })}
                >
                  Switch wallet to {config.name}
                </button>
              ) : (
                <button
                  type="button"
                  className="game-btn game-btn-gold"
                  onClick={create}
                  disabled={!canSign || !config.factory || Boolean(createdHere)}
                >
                  <Icon name="sprout" /> {createdHere ? "Vault created" : `Create vault on ${config.name}`}
                </button>
              )}
            </div>
            {review && review.chain === config.id && review.request.to === config.factory && review.request.account === account && (
              <OwnerTxDialog
                title="Review vault creation"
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
              <div className="plant-confirmed-card">
                <div className="game-key-badge">
                  <Icon name="check" />
                  <div>
                    <small>Your new vault is live on {config.name}</small>
                    <strong>
                      <AddressText config={config} address={createdHere} />
                    </strong>
                  </div>
                </div>
                <div className="actions">
                  <Link className="game-btn game-btn-gold" href={`/?vault=${createdHere}`}>
                    View in your farms <Icon name="arrow" />
                  </Link>
                  <Link className="game-btn game-btn-wood" href={`${vaultHref("/vault", createdHere)}#deposit-funds`}>
                    Deposit funds
                  </Link>
                  <Link className="game-btn game-btn-wood" href={vaultHref("/permissions", createdHere)}>
                    Set permissions
                  </Link>
                </div>
              </div>
            )}
          </div>
        </section>

        <aside className="stack">
          <Authority
            title="The keys stay with you."
            description="The factory keeps no control over your vault. A Farmhand cannot withdraw, enable swap tools, grant itself more, or revoke you."
          />
          <section className="vault-ledger ledger-form">
            <header className="vault-ledger-rail">
              <h2>
                <Icon name="search" /> Add an existing vault
              </h2>
            </header>
            <div className="ledger-form-body">
              <p className="small muted">
                Already deployed a FrogVault on {config.name}? Paste its address here. We verify the factory&apos;s VaultCreated log and confirm your wallet owns it.
              </p>
              <label className="field">
                <span>Vault address</span>
                <input value={manual} placeholder="0x…" onChange={(e) => setManual(e.target.value)} />
              </label>
              <button type="button" className="game-btn game-btn-wood" onClick={add} disabled={checking || !account || !config.factory}>
                {checking ? "Checking the factory…" : "Verify and add"}
              </button>
              {addError && <Notice kind="danger">{addError}</Notice>}
            </div>
          </section>
        </aside>
      </div>
      {connectOpen && <ConnectWalletModal onClose={() => setConnectOpen(false)} />}
    </>
  );
}
