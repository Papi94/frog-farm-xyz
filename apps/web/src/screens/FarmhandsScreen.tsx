"use client";

import Link from "next/link";
import { useState } from "react";
import { useConnection, useSwitchChain } from "wagmi";
import { art, farmhands } from "@/art/manifest";
import { useFarm, useSelectedVault, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { Notice, PageHeading, Passport, Status } from "@/components/ui";
import { chainConfigs } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";

const MAX_PORTRAIT_BYTES = 2 * 1024 * 1024;

/** Reads a PNG, JPEG or WebP under 2 MB into a data URL after checking that it decodes. Cosmetic only. */
export function usePortrait() {
  const [src, setSrc] = useState<string>();
  const [error, setError] = useState<string>();
  const choose = (file: File | undefined) => {
    setError(undefined);
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > MAX_PORTRAIT_BYTES) {
      setError("Use a PNG, JPEG or WebP image under 2 MB.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      const probe = new Image();
      probe.onload = () => setSrc(url);
      probe.onerror = () => setError("That image could not be read.");
      probe.src = url;
    };
    reader.readAsDataURL(file);
  };
  return { src, error, choose, reset: () => setSrc(undefined) };
}

export function FarmhandsScreen() {
  const { config, pickChain } = useFarm();
  const { vault } = useSelectedVault();
  const portrait = usePortrait();
  const [openedOn] = useState(config.id);
  const { isConnected } = useConnection();
  const { mutate: switchChain, isPending, error } = useSwitchChain();
  const activeVault = openedOn === config.id ? vault : undefined;
  const hireHref = vaultHref("/permissions", activeVault);
  const configureHref = vaultHref("/configure", activeVault);

  const chooseChain = (chainId: SupportedChainId) => {
    pickChain(chainId);
    if (isConnected && chainConfigs.find((chain) => chain.id === chainId)?.factory) switchChain({ chainId });
  };

  return (
    <>
      <PageHeading
        eyebrow="The Crew Barracks"
        title="Meet the Farmhands"
        description="Farmhands are automated trading agents that work your farm within your permit limits. Some use AI models, some follow simple rules, or you can bring your own."
        actions={
          isPending ? (
            <span className="muted" role="status">Switching world…</span>
          ) : config.factory ? (
            <div className="actions">
              <Link className="game-btn game-btn-gold game-btn-sm" href={hireHref}>
                <Icon name="permit" /> Draft a permit
              </Link>
              <Link className="game-btn game-btn-wood game-btn-sm" href={configureHref}>
                Working instructions
              </Link>
            </div>
          ) : (
            <Status label={`Not deployed on ${config.name} yet`} kind="warning" />
          )
        }
      />

      <div className="game-resting-banner">
        <SpotArt asset={art.restingFarmhand} className="game-resting-art" />
        <div>
          <Status label="Not working yet" kind="neutral" />
          <h3>The crew is resting while testnets finish warming up</h3>
          <p className="muted">
            No hosted Farmhand runner is active yet. You can still configure working instructions, seal real on-chain permits, or assign your own operator address.
          </p>
        </div>
      </div>

      <div className="flow-template-layout">
        <fieldset className="flow-template-picker">
          <legend>Choose a Farmhand &amp; world</legend>
          <div className="flow-template-options">
            {chainConfigs
              .filter((chain) => chain.testnet || chain.id === 8453)
              .map((chain) => {
                const hand = farmhands[chain.farmhand];
                const selected = config.id === chain.id;
                return (
                  <div key={chain.id} className={`flow-template-option ${selected ? "is-selected" : ""}`}>
                    <label className="flow-template-selector">
                      <input
                        className="sr-only"
                        type="radio"
                        name="farmhand-template"
                        checked={selected}
                        disabled={isPending}
                        onChange={() => chooseChain(chain.id as SupportedChainId)}
                      />
                      <span>
                        {hand.name} · {chain.name}
                      </span>
                      {selected && (
                        <span className="flow-choice-check" aria-hidden="true">
                          <Icon name="check" />
                        </span>
                      )}
                    </label>
                    <Passport
                      farmhand={chain.farmhand}
                      chain={chain}
                      status={{ label: "Not working yet", kind: "neutral" }}
                      portraitSrc={chain.farmhand === "blue-chip" ? portrait.src : undefined}
                    />
                    <p className="flow-template-description">
                      {chain.routeUnavailable ??
                        (chain.id === 296
                          ? "Trades tWBTC and tUSDC test tokens through the Hedera testnet oracle swap adapter."
                          : chain.testnet
                            ? "Trades test-token routes on Base Sepolia."
                            : "Planned for tokenized stocks on Base mainnet once contracts deploy.")}
                    </p>
                  </div>
                );
              })}
          </div>
          {error && <Notice kind="warning">Could not switch networks: {error.message}</Notice>}
        </fieldset>

        <div className="stack">
          <article className="card game-byo-card">
            <div className="game-byo-head">
              <SpotArt asset={art.customAgentFarmhand} className="game-byo-art" />
              <div>
                <span className="flow-form-kicker">
                  <Icon name="tools" /> CUSTOM OPERATOR
                </span>
                <h2>Bring your own agent</h2>
              </div>
            </div>
            <p className="muted">
              Already running your own rule-based bot or trading agent? Grant it a scoped permit on your vault—the exact same on-chain caps and Price Guard apply.
            </p>
            <Link className="game-btn game-btn-wood game-btn-sm" href={vaultHref("/permissions", activeVault) + (activeVault ? "&operator=custom" : "?operator=custom")}>
              <Icon name="permit" /> Grant a custom operator
            </Link>
          </article>

          <article className="card flow-custom-card">
            <span className="flow-form-kicker">
              <Icon name="upload" /> PORTRAIT STUDIO
            </span>
            <div className="flow-custom-art">
              {portrait.src ? (
                // eslint-disable-next-line @next/next/no-img-element -- local preview of the owner's own image
                <img src={portrait.src} alt="Your custom Farmhand portrait" />
              ) : (
                <>
                  <span className="flow-large-icon">
                    <Icon name="plus" />
                  </span>
                  <span className="mono small">YOUR CUSTOM PORTRAIT</span>
                </>
              )}
            </div>
            <h2>A familiar face.</h2>
            <p className="muted">Swap in your own artwork for Blue Chip locally. Its strategy template, version, and on-chain permits never change.</p>
            <div className="actions">
              <label className="game-btn game-btn-wood game-btn-sm">
                Choose portrait
                <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => portrait.choose(e.target.files?.[0])} />
              </label>
              {portrait.src && (
                <button type="button" className="btn btn-small" onClick={portrait.reset}>
                  Reset
                </button>
              )}
            </div>
            {portrait.error && <p className="flow-inline-error">{portrait.error}</p>}
            <p className="small muted">PNG, JPEG or WebP · up to 2 MB · kept in this browser only.</p>
          </article>
        </div>
      </div>

      <section className="card flow-boundary-banner">
        <div>
          <h2>How Farmhand safety works</h2>
          <p>
            Every decision an agent proposes is treated as untrusted input—checked against policy, simulated, and enforced again on-chain by your vault&apos;s caps, energy window, and Chainlink Price Guard.
          </p>
        </div>
        {config.factory && (
          <Link className="game-btn game-btn-gold game-btn-sm" href={hireHref}>
            Open Contract Desk <Icon name="arrow" />
          </Link>
        )}
      </section>
    </>
  );
}
