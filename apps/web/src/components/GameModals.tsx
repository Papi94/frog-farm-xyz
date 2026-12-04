"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { useConfig, useConnect, useConnection, useConnectors, usePublicClient, useSwitchChain, type Connector } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultAbi, frogVaultFactoryAbi } from "@/abi";
import { art } from "@/art/manifest";
import { chainConfigs } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { verifyVaultOrigin } from "@/lib/chainReads";
import { createVaultRequest } from "@/lib/createVault";
import { errorMessage } from "@/lib/errors";
import { shortAddress } from "@/lib/format";
import { useTx, useWatchedVaults } from "@/lib/hooks";
import { extractConfirmedVault, nextStepAfter, txFlowPhase, txHashOf } from "@/lib/journey";
import type { TxState } from "@/lib/tx";
import { useFarm, useFarmVaults, vaultHref } from "./FarmContext";
import { Icon } from "./icons";
import { FlowDoneScene, FlowInFlightCard, FlowRevertedCard, FlowUnconfirmedCard } from "./SignedFlowState";
import { SpotArt } from "./SpotArt";
import { AddressText, ChainLabel, Kv, Modal, Notice, Status } from "./ui";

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
                    { connector: c, chainId: config.factory ? (config.id as SupportedChainId) : undefined },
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
                    if (isConnected && live) switchChain({ chainId: c.id as SupportedChainId });
                  }}
                />
                <span className="game-network-main">
                  <ChainLabel name={c.name} testnet={c.testnet} future={!live} />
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

/** Real-state 4-step progress trail for planting a farm vault (driven by live tx state, never hardcoded). */
export function PlantProgressStepper({ status, planted }: { status: TxState["status"]; planted: boolean }) {
  const activeStep = planted || status === "confirmed" ? 4 : status === "pending" || status === "unconfirmed" ? 3 : status === "signing" ? 2 : 1;
  const steps = [
    { n: 1, label: "Review" },
    { n: 2, label: "Sign" },
    { n: 3, label: "Confirming" },
    { n: 4, label: "Created" },
  ] as const;

  return (
    <ol className="plant-stepper" aria-label="Vault creation progress">
      {steps.map((step) => {
        const done = planted ? true : step.n < activeStep;
        const current = !planted && step.n === activeStep;
        return (
          <li
            key={step.n}
            className={`plant-step ${done ? "is-done" : current ? "is-current" : "is-upcoming"}`}
            aria-current={current ? "step" : undefined}
          >
            <span className="plant-step-peg" aria-hidden="true">
              {done ? <Icon name="check" /> : step.n}
            </span>
            <span>{step.label}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** Tactile in-world planting modal: deploys a real vault via FrogVaultFactory.createVault(owner), or verifies & adds an existing one. */
export function PlantFarmModal({
  onClose,
  onConnect,
  onPlanted,
}: {
  onClose: () => void;
  onConnect: () => void;
  onPlanted?: (vault: Address) => void;
}) {
  const { config, account, canSign, pickChain } = useFarm();
  const { owned } = useFarmVaults();
  const { isConnected } = useConnection();
  const { mutate: switchChain } = useSwitchChain();
  const router = useRouter();
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: config.id });
  const tx = useTx();
  const watched = useWatchedVaults(config.id, account);

  const [manual, setManual] = useState("");
  const [checking, setChecking] = useState(false);
  const [checkingAgain, setCheckingAgain] = useState(false);
  const [addError, setAddError] = useState<string>();
  const [createdField, setCreatedField] = useState<{ address: Address; hash: Hex; chainId: number; owner: Address }>();
  const createdHere = createdField && createdField.chainId === config.id && createdField.owner === account ? createdField : undefined;

  const liveChains = chainConfigs.filter((c) => Boolean(c.factory));
  const exactCall = config.factory && account ? createVaultRequest(config.factory, account) : undefined;
  const phase = txFlowPhase(tx.state);
  const hash = txHashOf(tx.state);

  const plant = async () => {
    if (!config.factory || !account || !canSign || createdHere) return;
    setCreatedField(undefined);
    const factory = config.factory;
    const outcome = await tx.run(config.id, () =>
      writeContract(wagmiConfig, {
        chainId: config.id,
        account,
        address: factory,
        abi: frogVaultFactoryAbi,
        functionName: "createVault",
        args: [account],
      }),
    );
    if (outcome.kind !== "confirmed") return;
    const vault = extractConfirmedVault(outcome.receipt, factory, account);
    if (vault) {
      watched.add(vault);
      setCreatedField({ address: vault, hash: outcome.hash, chainId: config.id, owner: account });
      onPlanted?.(vault);
      void owned.refetch();
    }
  };

  const checkAgain = async () => {
    setCheckingAgain(true);
    try {
      await owned.refetch();
    } finally {
      setCheckingAgain(false);
    }
  };

  const addExisting = async () => {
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
      title={createdHere ? "Your vault is created" : phase === "in-flight" ? "Creating your vault" : "Create your first vault"}
      onClose={onClose}
      closeDisabled={tx.busy}
      footer={
        createdHere || phase === "unconfirmed" || phase === "reverted" ? (
          <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onClose}>
            Close
          </button>
        ) : phase === "in-flight" ? (
          <span className="small muted">Waiting for on-chain confirmation…</span>
        ) : (
          <>
            <button type="button" className="game-btn game-btn-wood" onClick={onClose} disabled={tx.busy}>
              Not now
            </button>
            {!config.factory ? (
              liveChains[0] ? (
                <button
                  type="button"
                  className="game-btn game-btn-gold"
                  onClick={() => {
                    pickChain(liveChains[0].id);
                    if (isConnected) switchChain({ chainId: liveChains[0].id as SupportedChainId });
                  }}
                >
                  Switch to {liveChains[0].name}
                </button>
              ) : null
            ) : !account ? (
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
                disabled={tx.busy}
              >
                <Icon name="sprout" /> Create vault on {config.name}
              </button>
            )}
          </>
        )
      }
    >
      <PlantProgressStepper status={tx.state.status} planted={Boolean(createdHere)} />

      {phase === "in-flight" ? (
        <FlowInFlightCard
          config={config}
          status={tx.state.status === "pending" ? "pending" : "signing"}
          hash={hash}
          artwork={art.seedSatchel}
        />
      ) : createdHere ? (
        <FlowDoneScene
          config={config}
          hash={createdHere.hash}
          eyebrow="Vault deployed on-chain"
          title="Your vault is created"
          artwork={art.farmerWelcome}
          summary={
            <p>
              Your vault is created: <strong>{shortAddress(createdHere.address)}</strong> on {config.name}.
            </p>
          }
          details={
            <p className="small muted">
              It starts completely empty and owned only by your wallet. Next, deposit funds into your vault.
            </p>
          }
          primary={nextStepAfter("create-vault", createdHere.address).primary}
          secondary={nextStepAfter("create-vault", createdHere.address).secondary}
          onNavigate={onClose}
        />
      ) : phase === "unconfirmed" && hash ? (
        <FlowUnconfirmedCard
          config={config}
          hash={hash}
          detail={tx.state.status === "unconfirmed" ? tx.state.error : undefined}
          checking={checkingAgain}
          onCheckAgain={() => void checkAgain()}
          fallback={{ label: "See your farms", href: "/" }}
          onNavigate={onClose}
        />
      ) : phase === "reverted" ? (
        <FlowRevertedCard
          config={config}
          hash={hash}
          error={tx.state.status === "failed" ? tx.state.error : "Transaction reverted on-chain."}
          onReset={tx.reset}
          resetLabel="Try again"
        />
      ) : (
        <>
          <div className="game-modal-intro">
            <SpotArt asset={art.seedSatchel} className="game-modal-satchel" />
            <div>
              <p className="game-modal-lead">
                Your farm is your own FrogVault smart contract on {config.name}—only you control it. It starts empty, with no Farmhands hired.
              </p>
            </div>
          </div>

          <div className="stack">
            {!config.factory && (
              <Notice kind="warning">
                <strong>Not deployed on {config.name} yet.</strong>{" "}
                Switch to a live testnet to create a real vault on-chain right now.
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
                <Icon name="eye" /> Read the fine print (exact contract call)
              </summary>
              <div className="game-fine-print-body">
                <Kv
                  rows={[
                    ["Network", `${config.name} (chain ${config.id})`],
                    ["Factory contract", config.factory ? <AddressText key="f" config={config} address={config.factory} /> : "Not deployed yet"],
                    ["Call", "createVault(owner)"],
                    ["Owner wallet", account ? <AddressText key="o" config={config} address={account} /> : "Connect a wallet"],
                    ...(exactCall ? [["Calldata", <span key="cd" className="mono small break">{exactCall.data}</span>] as [string, React.ReactNode]] : []),
                    ["Price-guard sequencer feed", config.sequencerUptimeFeed ? <AddressText key="s" config={config} address={config.sequencerUptimeFeed} /> : "None on this network"],
                    ["Starting state", "Empty balance · 0 adapters · 0 Farmhand permissions"],
                  ]}
                />
              </div>
            </details>

            {config.factory && (
              <details className="game-fine-print">
                <summary>
                  <Icon name="search" /> Already have a vault address on {config.name}?
                </summary>
                <div className="game-fine-print-body stack">
                  <p className="small muted">
                    Paste an existing vault address to add it here. We verify it against the factory&apos;s on-chain VaultCreated log and confirm your wallet owns it.
                  </p>
                  <form
                    className="game-inline-add"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!checking && account) void addExisting();
                    }}
                  >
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
                      type="submit"
                      className="game-btn game-btn-wood game-btn-sm"
                      disabled={checking || !account}
                    >
                      {checking ? "Checking…" : "Verify & add"}
                    </button>
                  </form>
                  {addError && <Notice kind="danger">{addError}</Notice>}
                </div>
              </details>
            )}

            {tx.state.status === "failed" && <Notice kind="danger">{tx.state.error}</Notice>}
          </div>
        </>
      )}
    </Modal>
  );
}
