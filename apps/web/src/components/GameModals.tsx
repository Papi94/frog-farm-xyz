"use client";

import { useRouter } from "next/navigation";
import { onboardCopy } from "@/lib/onboarding";
import { useCreateVaultNeedsGas, ZeroGasNotice } from "./ZeroGasNotice";
import { useState, useSyncExternalStore } from "react";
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

export interface WalletConnectorLike {
  uid: string;
  id: string;
  name: string;
  type?: string;
}

/** Single canonical getting-started step list shared across connect surfaces. */
export const CONNECT_STEPS = [
  "Connect wallet",
  "Create your vault",
  "Deposit",
  "Add an agent",
] as const;

/** Progress bar for connect surfaces: highlights step 1 when disconnected, marks step 1 done and step 2 current once connected. */
export function ConnectStepsBar({
  connected,
  compact = false,
}: {
  connected: boolean;
  compact?: boolean;
}) {
  const currentIndex = connected ? 1 : 0;
  return (
    <ol
      aria-label="Getting started steps"
      className={compact ? "ff-connect-steps ff-connect-steps--compact" : "ff-connect-steps"}
    >
      {CONNECT_STEPS.map((label, index) => {
        const isDone = connected && index === 0;
        const isCurrent = index === currentIndex;
        const stateClass = isDone ? "is-done" : isCurrent ? "is-current" : "";
        return (
          <li
            key={label}
            className={`ff-connect-step${stateClass ? ` ${stateClass}` : ""}`}
            aria-current={isCurrent ? "step" : undefined}
          >
            <span className="ff-connect-peg" aria-hidden="true">
              {isDone ? <Icon name="check" /> : index + 1}
            </span>
            <span>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

const subscribeNoop = () => () => {};

/** True when a legacy window.ethereum provider exists without EIP-6963 discovery. */
export function useHasLegacyEthereum(): boolean {
  return useSyncExternalStore(
    subscribeNoop,
    () => typeof window !== "undefined" && Boolean((window as { ethereum?: unknown }).ethereum),
    () => false,
  );
}

/**
 * Keeps EIP-6963 named browser wallets, drops the duplicate generic "Injected" connector,
 * and deduplicates wallets by normalized name. Falls back to one "Browser wallet" button
 * only when no EIP-6963 wallet announced itself and a legacy window.ethereum provider exists.
 */
export function selectWalletConnectors<T extends WalletConnectorLike>(
  connectors: readonly T[],
  options: { hasLegacyInjected?: boolean } = {},
): Array<{ connector: T; displayName: string }> {
  const isGenericInjected = (c: WalletConnectorLike) =>
    c.id === "injected" || c.name.trim().toLowerCase() === "injected";

  const named = connectors.filter((c) => !isGenericInjected(c));
  const seen = new Set<string>();
  const deduped: Array<{ connector: T; displayName: string }> = [];

  for (const connector of named) {
    const label = connector.name.trim();
    const key = label.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push({ connector, displayName: label });
  }

  if (deduped.length > 0) return deduped;

  if (options.hasLegacyInjected) {
    const fallback = connectors.find(isGenericInjected);
    if (fallback) return [{ connector: fallback, displayName: "Browser wallet" }];
  }

  return [];
}

/** Wallet connection modal showing EIP-6963 wallet names, one step list, and network picker. */
export function ConnectWalletModal({ onClose }: { onClose: () => void }) {
  const { config, account, pickChain } = useFarm();
  const { isConnected } = useConnection();
  const { mutate: connect, isPending, error } = useConnect();
  const rawConnectors: readonly Connector[] = useConnectors();
  const hasLegacyInjected = useHasLegacyEthereum();
  const connectors = selectWalletConnectors(rawConnectors, { hasLegacyInjected });
  const { mutate: switchChain } = useSwitchChain();

  return (
    <Modal
      title={account ? "Your wallet" : "Connect your wallet"}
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
            Your browser wallet owns your vaults. Only your wallet can create a vault, withdraw funds, or change a Farmhand&apos;s permissions.
          </p>
          <p className="small muted">Browser wallets only. Frog Farm never holds your keys or funds.</p>
        </div>
      </div>

      <ConnectStepsBar connected={Boolean(account)} compact />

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
              No browser wallet extension was found yet. Install MetaMask, Rabby, or Coinbase Wallet and reload this page to connect.
            </Notice>
          ) : (
            connectors.map(({ connector, displayName }) => (
              <button
                key={connector.uid}
                type="button"
                className="game-btn game-btn-gold game-btn-block"
                disabled={isPending}
                onClick={() =>
                  connect(
                    { connector, chainId: config.factory ? (config.id as SupportedChainId) : undefined },
                    { onSuccess: () => onClose() },
                  )
                }
              >
                <Icon name="wallet" />
                {isPending ? `Connecting ${displayName}…` : `Connect ${displayName}`}
              </button>
            ))
          )}
          {error && <Notice kind="danger">{error.message}</Notice>}
        </div>
      )}

      <fieldset className="game-network-picker">
        <legend>Network</legend>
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
                  <small>{live ? "Vaults available" : "Not deployed yet"}</small>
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

/** Plain explanation of the vault rules: the limits first, the price check last as an extra layer. */
export function FenceRulesModal({ onClose }: { onClose: () => void }) {
  return (
    <Modal
      title="How vault rules protect you"
      onClose={onClose}
      footer={
        <button type="button" className="game-btn game-btn-gold" onClick={onClose}>
          Got it
        </button>
      }
    >
      <div className="game-modal-intro">
        <SpotArt asset={art.priceGuardScale} className="game-modal-character" />
        <div>
          <p className="game-modal-lead">
            Your limits do the work. Every rule lives inside your own vault contract on-chain.
          </p>
        </div>
      </div>

      <ul className="game-rules-list">
        <li>
          <span className="game-rule-mark" aria-hidden="true"><Icon name="wallet" /></span>
          <div>
            <strong>Only you can withdraw</strong>
            <p>Agents can trade. They can never withdraw or change your limits. Agents never hold your keys.</p>
          </div>
        </li>
        <li>
          <span className="game-rule-mark" aria-hidden="true"><Icon name="clock" /></span>
          <div>
            <strong>Limits enforced on-chain</strong>
            <p>The limits you sign set the tokens, how much per trade, how much in total, how often, and until when. Your vault checks every trade against them.</p>
          </div>
        </li>
        <li>
          <span className="game-rule-mark" aria-hidden="true"><Icon name="gate" /></span>
          <div>
            <strong>Stop any agent anytime</strong>
            <p>One transaction from your wallet. Its next trade fails. A trade that already settled stays settled.</p>
          </div>
        </li>
        <li>
          <span className="game-rule-mark" aria-hidden="true"><Icon name="shield" /></span>
          <div>
            <strong>Price check · an extra layer</strong>
            <p>Your limits always apply. On top of them, where the check is on, your vault refuses a fill more than your allowed spread below the Chainlink price. The default is 2.00% for the pair.</p>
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
  // The same zero-gas gate as /deploy, so the vault pill, the test-funds hand-off and Home never open a doomed prompt.
  const zeroGas = useCreateVaultNeedsGas(config, account);
  const phase = txFlowPhase(tx.state);
  const hash = txHashOf(tx.state);

  const plant = async () => {
    if (!config.factory || !account || !canSign || zeroGas || createdHere) return;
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
      title={createdHere ? "Your vault is created" : phase === "in-flight" ? "Creating your vault" : onboardCopy("create-vault")}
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
                  Use {liveChains[0].name}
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
                className={`game-btn ${zeroGas ? "game-btn-wood" : "game-btn-gold"}`}
                onClick={plant}
                disabled={tx.busy || zeroGas}
                data-create-vault-blocked={zeroGas || undefined}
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
          artwork={art.vaultBarnChest}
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
          fallback={{ label: "See your vaults", href: "/" }}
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
            <SpotArt asset={art.vaultBarnChest} className="game-modal-satchel" />
            <div>
              <p className="game-modal-lead">
                Your vault holds your money on-chain, on {config.name}. Only you can withdraw. It starts empty, with no agent added.
              </p>
            </div>
          </div>

          <div className="stack">
            {zeroGas && !createdHere && <ZeroGasNotice config={config} onNavigate={onClose} />}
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
                        Use {c.name}
                      </button>
                    ))}
                  </div>
                )}
              </Notice>
            )}

            <details className="game-fine-print">
              <summary>
                <Icon name="eye" /> Read the fine print · exact contract call
              </summary>
              <div className="game-fine-print-body">
                <Kv
                  rows={[
                    ["Network", `${config.name} · chain ${config.id}`],
                    ["Factory contract", config.factory ? <AddressText key="f" config={config} address={config.factory} /> : "Not deployed yet"],
                    ["Call", "createVault"],
                    ["Owner wallet", account ? <AddressText key="o" config={config} address={account} /> : "Connect a wallet"],
                    ...(exactCall ? [["Calldata", <span key="cd" className="mono small break">{exactCall.data}</span>] as [string, React.ReactNode]] : []),
                    ["Price check sequencer feed", config.sequencerUptimeFeed ? <AddressText key="s" config={config} address={config.sequencerUptimeFeed} /> : "None on this network"],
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
