"use client";

import Link from "next/link";
import { useState } from "react";
import { useConnection, useSwitchChain } from "wagmi";
import { farmhands } from "@/art/manifest";
import { useFarm, useSelectedVault, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { Notice, PageHeading, Passport } from "@/components/ui";
import { baseConfig, hederaTestnetConfig } from "@/config/chains";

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
  const { config, pickChain, demo } = useFarm();
  const { vault } = useSelectedVault();
  const portrait = usePortrait();
  const [openedOn] = useState(config.id);
  const { isConnected } = useConnection();
  const { mutate: switchChain, isPending, error } = useSwitchChain();
  const configureHref = vaultHref("/configure", openedOn === config.id ? vault : undefined);
  const chooseChain = (chainId: typeof baseConfig.id | typeof hederaTestnetConfig.id) => {
    if (demo || !isConnected) pickChain(chainId);
    else switchChain({ chainId }, { onSuccess: () => pickChain(chainId) });
  };
  return (
    <>
      <PageHeading
        eyebrow="Strategy templates"
        title="Farmhands"
        description="Choose a strategy, then set its parameters and vault permissions."
        actions={
          isPending ? <span className="muted" role="status">Switching network…</span> : (
            <Link className="btn btn-primary" href={configureHref}>Configure {farmhands[config.farmhand].name}</Link>
          )
        }
      />
      <div className="flow-template-layout">
        <fieldset className="flow-template-picker">
          <legend>Select a versioned template</legend>
          <div className="flow-template-options">
            {[baseConfig, hederaTestnetConfig].map((chain) => {
              const hand = farmhands[chain.farmhand];
              const selected = config.id === chain.id;
              return (
                <div key={chain.id} className={`flow-template-option ${selected ? "is-selected" : ""}`}>
                  <label className="flow-template-selector">
                    <input className="sr-only" type="radio" name="farmhand-template" checked={selected} disabled={isPending}
                      onChange={() => chooseChain(chain.id as typeof baseConfig.id | typeof hederaTestnetConfig.id)} />
                    <span>{hand.name} · {chain.name}</span>
                    {selected && <span className="flow-choice-check" aria-hidden="true"><Icon name="check" /></span>}
                  </label>
                  <Passport farmhand={chain.farmhand}
                    status={chain.testnet ? { label: "Testnet demo", kind: "info" } : { label: "Available", kind: "success" }}
                    portraitSrc={chain.farmhand === "blue-chip" ? portrait.src : undefined} />
                  <p className="flow-template-description">
                    {chain.testnet
                      ? "Swaps tWBTC and tUSDC through the Hedera testnet OracleSwapAdapter. Test assets only."
                      : "Swaps USDC and supported stock tokens such as NVDAc through Uniswap v3 or an exact v4 pool."}
                  </p>
                </div>
              );
            })}
          </div>
          {error && <Notice kind="warning">Could not switch networks: {error.message}</Notice>}
        </fieldset>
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
          <p className="muted">Bring your own artwork to Blue Chip. Its template, version and permissions stay in view.</p>
          <div className="actions">
            <label className="btn btn-secondary">
              Choose custom portrait
              <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => portrait.choose(e.target.files?.[0])} />
            </label>
            {portrait.src && (
              <button type="button" className="btn btn-small" onClick={portrait.reset}>
                Reset
              </button>
            )}
          </div>
          {portrait.error && <p className="flow-inline-error">{portrait.error}</p>}
          <p className="small muted">PNG, JPEG or WebP · up to 2 MB · this page only, never uploaded.</p>
          <div className="flow-portrait-rule">
            <Icon name="permit" /> Custom art. Same permission boundaries.
          </div>
        </article>
      </div>
      <section className="card flow-boundary-banner">
        <div>
          <h2>What a Farmhand can do</h2>
          <p>
            Model output is untrusted. It is validated, policy-checked and simulated before submission. The operator can only call execute for its own
            grants and has no access to owner functions.
          </p>
        </div>
        <Link className="btn btn-secondary" href={vaultHref("/permissions", vault)}>
          Explore permissions
        </Link>
      </section>
      {config.id === hederaTestnetConfig.id && config.tokens.length < 2 && (
        <Notice kind="warning">The Hedera testnet demo tokens are not configured. Set the tUSDC and tWBTC addresses in the environment.</Notice>
      )}
    </>
  );
}
