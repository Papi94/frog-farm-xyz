"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { useConfig, useConnection, usePublicClient, useSwitchChain } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultAbi, frogVaultFactoryAbi } from "@/abi";
import { art } from "@/art/manifest";
import { useFarm, useFarmVaults, vaultHref } from "@/components/FarmContext";
import { ConnectWalletModal, PlantProgressStepper } from "@/components/GameModals";
import { Icon } from "@/components/icons";
import { OwnerTxDialog } from "@/components/OwnerTxDialog";
import { FlowDoneScene } from "@/components/SignedFlowState";
import { SpotArt } from "@/components/SpotArt";
import { AddressText, Authority, ChainLabel, Kv, Notice, PageHeading } from "@/components/ui";
import { chainConfigs } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { verifyVaultOrigin } from "@/lib/chainReads";
import { errorMessage } from "@/lib/errors";
import { createVaultRequest } from "@/lib/createVault";
import { shortAddress } from "@/lib/format";
import { extractConfirmedVault, nextStepAfter } from "@/lib/journey";
import type { TxOutcome } from "@/lib/tx";
import { useNativeGasBalance, useWatchedVaults } from "@/lib/hooks";
import { renderPlanCatalogLine } from "@/lib/reports/catalog";
import { isTestFundsAvailable } from "@/lib/walletFunds";

/** True when a connected wallet's native balance is known to be zero on a network where vaults can be created. */
export function deployNeedsGas(input: { account?: string; factoryDeployed: boolean; nativeBalance?: bigint }): boolean {
  return Boolean(input.account) && input.factoryDeployed && input.nativeBalance === 0n;
}

export function DeployScreen() {
  const { config, account, canSign, pickChain, selectVault } = useFarm();
  const { owned } = useFarmVaults();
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
  const [createdField, setCreatedField] = useState<{ address: Address; hash: Hex; chainId: number; owner: Address }>();
  const [unconfirmedDeploy, setUnconfirmedDeploy] = useState<{ hash: Hex; chainId: number; owner: Address }>();
  const createdHere = createdField && createdField.chainId === config.id && createdField.owner === account ? createdField : undefined;
  const unconfirmedHere =
    unconfirmedDeploy && unconfirmedDeploy.chainId === config.id && unconfirmedDeploy.owner === account ? unconfirmedDeploy : undefined;

  const liveChains = chainConfigs.filter((c) => Boolean(c.factory));
  // Creating a vault costs a network fee, so say so before the wallet opens rather than after it fails.
  const gas = useNativeGasBalance(config, account, { enabled: Boolean(config.factory), pollWhileZero: 15_000 });
  const zeroGas = deployNeedsGas({ account, factoryDeployed: Boolean(config.factory), nativeBalance: gas.data });

  const create = () => {
    if (!config.factory || !account || !canSign || createdHere || unconfirmedHere) return;
    setCreatedField(undefined);
    setReview({ chain: config.id, request: createVaultRequest(config.factory, account) });
  };
  const recordCreation = (outcome: TxOutcome, factory: Address, owner: Address, chainId: number) => {
    if (outcome.kind === "unconfirmed") {
      setUnconfirmedDeploy({ hash: outcome.hash, chainId, owner });
      return;
    }
    if (outcome.kind !== "confirmed") return;
    setUnconfirmedDeploy(undefined);
    const vault = extractConfirmedVault(outcome.receipt, factory, owner);
    if (vault) {
      watched.add(vault);
      selectVault(vault);
      setCreatedField({ address: vault, hash: outcome.hash, chainId, owner });
      void owned.refetch();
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
      selectVault(vault);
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
        eyebrow="Vault"
        title="Create a vault"
        description="A vault holds your money on-chain. Only you can withdraw or change its limits."
      />
      <div className="flow-two-columns">
        <section className="vault-ledger ledger-form">
          <header className="vault-ledger-rail">
            <h2>
              <Icon name="sprout" /> New vault
            </h2>
            <ChainLabel name={config.name} testnet={config.testnet} />
          </header>
          <div className="stack ledger-form-body">
            <PlantProgressStepper status={createdHere ? "confirmed" : review ? "signing" : "idle"} planted={Boolean(createdHere)} />
            {!config.factory && (
              <Notice kind="warning">
                <strong>Not deployed on {config.name} yet.</strong> Switch to a live testnet to create a vault on-chain.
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

            {zeroGas && (
              <Notice kind="warning">
                <span data-deploy-no-gas>{renderPlanCatalogLine("plan-onboard-no-gas", [{ key: "gas", kind: "symbol", value: config.chain.nativeCurrency.symbol }])}</span>
                {isTestFundsAvailable(config) && (
                  <div className="actions" style={{ marginTop: 8 }}>
                    <Link className="game-btn game-btn-wood game-btn-sm" href="/faucet/">
                      <Icon name="sprout" /> {renderPlanCatalogLine("plan-onboard-get-test-funds")}
                    </Link>
                  </div>
                )}
              </Notice>
            )}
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
                  disabled={!canSign || !config.factory || zeroGas || Boolean(createdHere) || Boolean(unconfirmedHere)}
                >
                  <Icon name="sprout" />{" "}
                  {createdHere ? "Vault created" : unconfirmedHere ? "Vault creation pending check" : `Create vault on ${config.name}`}
                </button>
              )}
            </div>
            <details className="game-fine-print">
              <summary>
                <Icon name="eye" /> Read the fine print · {config.name} deployment record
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
            <div className="game-modal-intro">
              <SpotArt asset={art.seedSatchel} className="game-modal-satchel" />
              <p className="game-modal-lead">
                {createdHere
                  ? `Your new vault is live on ${config.name}. Next, view your vaults, deposit tokens, or set Farmhand permissions.`
                  : "Your vault starts empty, with no swap adapters enabled and no Farmhands hired. Every vault is identified cleanly by its address and network."}
              </p>
            </div>


            {unconfirmedHere && !review && (
              <Notice kind="warning">
                <strong>Vault creation broadcast is still unconfirmed.</strong> Check transaction{" "}
                <span className="mono">{shortAddress(unconfirmedHere.hash)}</span> on the explorer before creating another vault.
                <div className="actions" style={{ marginTop: 8 }}>
                  <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={() => void owned.refetch()}>
                    Check again
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={() => setUnconfirmedDeploy(undefined)}
                  >
                    I checked, start over
                  </button>
                </div>
              </Notice>
            )}
            {review && review.chain === config.id && review.request.to === config.factory && review.request.account === account && (
              <OwnerTxDialog
                title="Review vault creation"
                receiptTitle="Create vault"
                artwork={art.seedSatchel}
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
                onUnconfirmedReset={() => setUnconfirmedDeploy(undefined)}
                onCheckAgain={() => void owned.refetch()}
                unconfirmedFallback={{ label: "See your vaults", href: "/" }}
                onSubmitted={(outcome) => recordCreation(outcome, review.request.to, review.request.account, review.chain)}
                renderConfirmed={(outcome) => {
                  const vault = extractConfirmedVault(outcome.receipt, review.request.to, review.request.account);
                  const links = vault ? nextStepAfter("create-vault", vault) : { primary: { label: "See your vaults", href: "/" } };
                  return (
                    <FlowDoneScene
                      config={config}
                      hash={outcome.hash}
                      eyebrow="Vault deployed on-chain"
                      title="Your vault is created"
                      artwork={art.farmerWelcome}
                      summary={
                        <p>
                          Your vault is created:{" "}
                          <strong>{vault ? shortAddress(vault) : "new FrogVault"}</strong> on {config.name}.
                        </p>
                      }
                      details={
                        <p className="small muted">
                          It starts completely empty and owned solely by your wallet. Next, deposit funds so your Farmhands have tokens to trade.
                        </p>
                      }
                      primary={links.primary}
                      secondary={"secondary" in links ? links.secondary : undefined}
                      onNavigate={() => setReview(undefined)}
                    />
                  );
                }}
                keepOpenWhileBusy
              />
            )}
            {createdHere && !review && (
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
                primary={nextStepAfter("create-vault", createdHere.address).primary}
                secondary={nextStepAfter("create-vault", createdHere.address).secondary}
                onAgain={{ label: "Create another vault", onClick: () => setCreatedField(undefined) }}
              />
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
            <form
              className="ledger-form-body"
              onSubmit={(event) => {
                event.preventDefault();
                if (!checking && account && config.factory) void add();
              }}
            >
              <p className="small muted">
                Already deployed a FrogVault on {config.name}? Paste its address here. The app looks for the factory&apos;s VaultCreated event in the origin scan window and checks that your wallet owns the vault.
              </p>
              <label className="field">
                <span>Vault address</span>
                <input value={manual} placeholder="0x…" onChange={(e) => setManual(e.target.value)} />
              </label>
              <button type="submit" className="game-btn game-btn-wood" disabled={checking || !account || !config.factory}>
                {checking ? "Checking the factory…" : "Verify and add"}
              </button>
              {addError && <Notice kind="danger">{addError}</Notice>}
            </form>
          </section>
        </aside>
      </div>
      {connectOpen && <ConnectWalletModal onClose={() => setConnectOpen(false)} />}
    </>
  );
}
