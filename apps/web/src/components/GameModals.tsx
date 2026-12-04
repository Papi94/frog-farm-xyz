"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { getAddress, isAddress, parseEventLogs, type Address } from "viem";
import { useConfig, useConnect, useConnection, useConnectors, usePublicClient, useSwitchChain, type Connector } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultFactoryAbi } from "@/abi";
import { art } from "@/art/manifest";
import { chainConfigs } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { verifyVaultOrigin } from "@/lib/chainReads";
import { errorMessage } from "@/lib/errors";
import { useTx, useWatchedVaults } from "@/lib/hooks";
import { useFarm, vaultHref } from "./FarmContext";
import { Icon } from "./icons";
import { SpotArt } from "./SpotArt";
import { AddressText, ChainLabel, Kv, Modal, Notice, Status, TxStatus } from "./ui";

const NAME_KEY = (chainId: number, vault: Address) => `frogfarm:name:${chainId}:${vault.toLowerCase()}`;

/** In-world wallet keyring modal for connecting an injected browser wallet and choosing a network. */
export function ConnectWalletModal({ onClose }: { onClose: () => void }) {
  const { config, account, pickChain } = useFarm();
  const { isConnected } = useConnection();
  const { mutate: connect, isPending, error } = useConnect();
  const connectors: readonly Connector[] = useConnectors();
  const { mutate: switchChain } = useSwitchChain();

  return (
    <Modal
      title={account ? "Your keys are in hand" : "Pick up your keys"}
      onClose={onClose}
      footer={
        <button type="button" className="game-btn game-btn-wood" onClick={onClose}>
          Close
        </button>
      }
    >
      <div className="game-modal-intro">
        <SpotArt asset={art.farmerWelcome} className="game-modal-character" />
        <div>
          <p className="game-modal-lead">
            Your browser wallet is the deed to your farm. Only your keys can plant a vault, move funds, or change a Farmhand&apos;s permit.
          </p>
          <p className="small muted">Injected browser wallets only. Frog Farm never holds keys or custody.</p>
        </div>
      </div>

      {account ? (
        <div className="game-key-badge">
          <Icon name="check" />
          <div>
            <small>Connected owner</small>
            <strong>
              <AddressText config={config} address={account} />
            </strong>
          </div>
          <Status label="Connected" kind="success" />
        </div>
      ) : (
        <div className="game-connector-stack">
          {connectors.length === 0 ? (
            <Notice kind="info">
              No browser wallet extension was found yet. Install a browser wallet (such as MetaMask, Rabby, or Coinbase Wallet) and reload this page to connect.
            </Notice>
          ) : (
            connectors.map((c) => (
              <button
                key={c.uid}
                type="button"
                className="game-btn game-btn-gold game-btn-block"
                disabled={isPending}
                onClick={() =>
                  connect(
                    { connector: c, chainId: config.id as SupportedChainId },
                    { onSuccess: () => onClose() },
                  )
                }
              >
                <Icon name="wallet" />
                {isPending ? `Connecting ${c.name}…` : `Connect ${c.name}`}
              </button>
            ))
          )}
          {error && <Notice kind="danger">{error.message}</Notice>}
        </div>
      )}

      <fieldset className="game-network-picker">
        <legend>Choose your world</legend>
        <div className="game-network-grid">
          {chainConfigs.map((c) => {
            const selected = c.id === config.id;
            const live = Boolean(c.factory);
            return (
              <label key={c.id} className={`game-network-option ${selected ? "is-selected" : ""}`}>
                <input
                  className="sr-only"
                  type="radio"
                  name="ff-world-network"
                  value={c.id}
                  checked={selected}
                  onChange={() => {
                    pickChain(c.id);
                    if (isConnected) switchChain({ chainId: c.id as SupportedChainId });
                  }}
                />
                <span className="game-network-main">
                  <ChainLabel name={c.name} testnet={c.testnet} />
                  <small>{live ? "Live factory ready" : "Not deployed yet"}</small>
                </span>
                <span className={`game-network-dot ${live ? "is-live" : "is-pending"}`} aria-hidden="true" />
              </label>
            );
          })}
        </div>
      </fieldset>
    </Modal>
  );
}

/** Friendly explanation of the on-chain fence & Chainlink Price-Guard Scarecrow. */
export function FenceRulesModal({ onClose }: { onClose: () => void }) {
  return (
    <Modal
      title="How the farm fence protects you"
      onClose={onClose}
      footer={
        <button type="button" className="game-btn game-btn-gold" onClick={onClose}>
          Got it
        </button>
      }
    >
      <div className="game-modal-intro">
        <SpotArt asset={art.priceScarecrow} className="game-modal-character" />
        <div>
          <p className="game-modal-lead">
            Every rule lives inside your own vault contract on-chain. Your Farmhand can only trade inside the fence you build.
          </p>
        </div>
      </div>

      <ul className="game-rules-list">
        <li>
          <span className="game-rule-mark" aria-hidden="true"><Icon name="wallet" /></span>
          <div>
            <strong>Only you hold the keys</strong>
            <p>Only your wallet can withdraw tokens, add tools, sign permits, or revoke a Farmhand. Agents never hold owner keys.</p>
          </div>
        </li>
        <li>
          <span className="game-rule-mark" aria-hidden="true"><Icon name="shield" /></span>
          <div>
            <strong>Price-Guard Scarecrow (Chainlink floor)</strong>
            <p>Before any swap settles, your vault checks Chainlink USD feeds and blocks fills that land below your allowed spread (2.00% combined default).</p>
          </div>
        </li>
        <li>
          <span className="game-rule-mark" aria-hidden="true"><Icon name="clock" /></span>
          <div>
            <strong>Hard caps &amp; energy windows</strong>
            <p>Every permit caps how much a Farmhand can spend per trade, its total budget, how many trades it can make per 6-hour window (default 4), and when it expires.</p>
          </div>
        </li>
        <li>
          <span className="game-rule-mark" aria-hidden="true"><Icon name="gate" /></span>
          <div>
            <strong>Cancel anytime</strong>
            <p>Revoking a permit blocks every later trade immediately. It does not undo a trade that already settled on-chain.</p>
          </div>
        </li>
      </ul>
    </Modal>
  );
}

/** Tactile in-world planting modal: deploys a real vault via FrogVaultFactory.createVault(owner), or verifies & adds an existing one. */
export function PlantFarmModal({ onClose, onConnect }: { onClose: () => void; onConnect: () => void }) {
  const { config, account, canSign, pickChain } = useFarm();
  const { isConnected } = useConnection();
  const { mutate: switchChain } = useSwitchChain();
  const router = useRouter();
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: config.id });
  const tx = useTx();
  const watched = useWatchedVaults(config.id, account);

  // Never prefill an invented farm name. Blank defaults honestly to the real vault address.
  const [label, setLabel] = useState("");
  const [manual, setManual] = useState("");
  const [checking, setChecking] = useState(false);
  const [addError, setAddError] = useState<string>();
  const [createdField, setCreatedField] = useState<{ address: Address; chainId: number; owner: Address }>();
  const createdHere = createdField && createdField.chainId === config.id && createdField.owner === account ? createdField.address : undefined;

  const liveChains = chainConfigs.filter((c) => Boolean(c.factory));

  const plant = async () => {
    if (!config.factory || !account || !canSign || createdHere) return;
    setCreatedField(undefined);
    const factory = config.factory;
    const outcome = await tx.run(config.id, () =>
      writeContract(wagmiConfig, {
        chainId: config.id as SupportedChainId,
        address: factory,
        abi: frogVaultFactoryAbi,
        functionName: "createVault",
        args: [account],
      }),
    );
    if (outcome.kind !== "confirmed") return;
    const [created] = parseEventLogs({
      abi: frogVaultFactoryAbi,
      eventName: "VaultCreated",
      logs: outcome.receipt.logs,
    }).filter((l) => l.address.toLowerCase() === factory.toLowerCase());
    if (created) {
      watched.add(created.args.vault);
      if (label.trim()) window.localStorage.setItem(NAME_KEY(config.id, created.args.vault), label.trim().slice(0, 40));
      setCreatedField({ address: created.args.vault, chainId: config.id, owner: account });
    }
  };

  const addExisting = async () => {
    setAddError(undefined);
    const text = manual.trim();
    if (!isAddress(text, { strict: false })) return setAddError("Enter a valid 0x vault address.");
    const vault = getAddress(text);
    if (!client) return;
    setChecking(true);
    try {
      const origin = await verifyVaultOrigin(client, config, vault);
      if (origin.status !== "verified") return setAddError(origin.reason);
      watched.add(vault);
      setManual("");
      onClose();
      router.push(vaultHref("/vault", vault));
    } catch (e) {
      setAddError(`Could not check that vault: ${errorMessage(e)}`);
    } finally {
      setChecking(false);
    }
  };

  return (
    <Modal
      title={createdHere ? "Your new farm is planted" : "Plant your first farm"}
      onClose={onClose}
      closeDisabled={tx.busy}
      footer={
        createdHere ? (
          <>
            <Link className="game-btn game-btn-wood" href={vaultHref("/vault", createdHere)} onClick={onClose}>
              Open the barn
            </Link>
            <Link className="game-btn game-btn-gold" href={vaultHref("/permissions", createdHere)} onClick={onClose}>
              Hire a Farmhand <Icon name="arrow" />
            </Link>
          </>
        ) : (
          <>
            <button type="button" className="game-btn game-btn-wood" onClick={onClose} disabled={tx.busy}>
              Not now
            </button>
            {!account ? (
              <button
                type="button"
                className="game-btn game-btn-gold"
                onClick={() => {
                  onClose();
                  onConnect();
                }}
              >
                <Icon name="wallet" /> Connect wallet first
              </button>
            ) : !canSign ? (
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
                onClick={plant}
                disabled={!config.factory || tx.busy}
              >
                <Icon name="sprout" />
                {tx.busy ? "Planting on-chain…" : `Plant farm on ${config.name}`}
              </button>
            )}
          </>
        )
      }
    >
      <div className="game-modal-intro">
        <SpotArt asset={art.seedSatchel} className="game-modal-satchel" />
        <div>
          <p className="game-modal-lead">
            {createdHere
              ? `Your personal vault contract is live on ${config.name}. Next, drop tokens into your barn and seal a Farmhand's work permit.`
              : `This creates your own FrogVault smart contract on ${config.name}. It starts completely empty, with no Farmhands hired and only your wallet in charge.`}
          </p>
        </div>
      </div>

      {createdHere ? (
        <div className="game-key-badge">
          <Icon name="check" />
          <div>
            <small>Your new vault on {config.name}</small>
            <strong>
              <AddressText config={config} address={createdHere} />
            </strong>
          </div>
          <Status label="Planted" kind="success" />
        </div>
      ) : (
        <div className="stack">
          {!config.factory && (
            <Notice kind="warning">
              <strong>{config.name} isn&apos;t deployed yet.</strong>{" "}
              {liveChains.length > 0
                ? "Switch to a live testnet below to plant a real farm right now."
                : "No FrogVaultFactory address is configured in this environment yet."}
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

          <label className="field">
            <span>Personal label (optional)</span>
            <input
              value={label}
              maxLength={40}
              placeholder="Leave blank to show the vault address"
              onChange={(e) => setLabel(e.target.value)}
            />
            <small>Saved only in this browser. Vaults have no on-chain name.</small>
          </label>

          <details className="game-fine-print">
            <summary>
              <Icon name="eye" /> Read the fine print (exact contract call)
            </summary>
            <div className="game-fine-print-body">
              <Kv
                rows={[
                  ["Network", `${config.name} (chain ${config.id})`],
                  ["Factory contract", config.factory ? <AddressText key="f" config={config} address={config.factory} /> : "Not deployed yet"],
                  ["Call", "createVault(owner)"],
                  ["Owner wallet", account ? <AddressText key="o" config={config} address={account} /> : "Connect a wallet"],
                  ["Price-guard sequencer feed", config.sequencerUptimeFeed ? <AddressText key="s" config={config} address={config.sequencerUptimeFeed} /> : "None on this network"],
                  ["Starting state", "Empty balance · 0 adapters · 0 Farmhand permits"],
                ]}
              />
            </div>
          </details>

          <details className="game-fine-print">
            <summary>
              <Icon name="search" /> Already have a vault address on {config.name}?
            </summary>
            <div className="game-fine-print-body stack">
              <p className="small muted">
                Paste an existing vault address to add it here. We verify it against the factory&apos;s on-chain VaultCreated log first so look-alike contracts are refused.
              </p>
              <div className="game-inline-add">
                <label className="sr-only" htmlFor="game-existing-vault">
                  Existing vault address
                </label>
                <input
                  id="game-existing-vault"
                  value={manual}
                  placeholder="0x…"
                  onChange={(e) => setManual(e.target.value)}
                />
                <button
                  type="button"
                  className="game-btn game-btn-wood game-btn-sm"
                  onClick={addExisting}
                  disabled={checking || !account || !config.factory}
                >
                  {checking ? "Checking…" : "Verify & add"}
                </button>
              </div>
              {addError && <Notice kind="danger">{addError}</Notice>}
            </div>
          </details>

          {(!createdField || createdHere) && <TxStatus config={config} state={tx.state} />}
        </div>
      )}
    </Modal>
  );
}
