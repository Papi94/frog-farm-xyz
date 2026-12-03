"use client";

import Link from "next/link";
import { useState } from "react";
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
  return (
    <>
      <PageHeading
        eyebrow="Meet your crew"
        title="A few good Farmhands."
        description="Predefined strategies with a familiar face. You choose the parameters; your vault enforces the permissions."
        actions={
          <Link className="btn btn-primary" href={vaultHref("/configure", vault)}>
            Configure {config.farmhand === "hash" ? farmhands.hash.name : "Stock Trader"}
          </Link>
        }
      />
      <div className="flow-template-layout">
        <fieldset className="flow-template-picker">
          <legend>Select a versioned template</legend>
          <div className="flow-template-options">
            <div className={`flow-template-option ${config.id === baseConfig.id ? "is-selected" : ""}`}>
              <label className="flow-template-selector">
                <input type="radio" name="farmhand-template" checked={config.id === baseConfig.id} disabled={demo} onChange={() => pickChain(baseConfig.id)} />
                <span>Stock Trader on Base</span>
                <span className="flow-choice-check" aria-hidden="true">
                  <Icon name="check" />
                </span>
              </label>
              <Passport
                farmhand="blue-chip"
                status={{ label: "Available", kind: "success" }}
                portraitSrc={portrait.src}
                actions={
                  <Link className="btn btn-primary btn-block" href={vaultHref("/configure", vault)} onClick={() => !demo && pickChain(baseConfig.id)}>
                    Choose Blue Chip
                  </Link>
                }
              />
              <p className="flow-template-description">
                Tends the market, one approved swap at a time: USDC against Coinbase stock tokens such as NVDAc, through Uniswap v3 or an exact v4 pool.
              </p>
            </div>
            <div className={`flow-template-option ${config.id === hederaTestnetConfig.id ? "is-selected" : ""}`}>
              <label className="flow-template-selector">
                <input
                  type="radio"
                  name="farmhand-template"
                  checked={config.id === hederaTestnetConfig.id}
                  disabled={demo}
                  onChange={() => pickChain(hederaTestnetConfig.id)}
                />
                <span>Testnet demo on Hedera</span>
                <span className="flow-choice-check" aria-hidden="true">
                  <Icon name="check" />
                </span>
              </label>
              <Passport
                farmhand="hash"
                status={{ label: "Testnet demo", kind: "info" }}
                actions={
                  <button type="button" className="btn btn-secondary btn-block" disabled={demo} onClick={() => pickChain(hederaTestnetConfig.id)}>
                    {demo ? "Live testnet only" : "Switch to Hedera testnet"}
                  </button>
                }
              />
              <p className="flow-template-description">
                Swaps tWBTC and tUSDC on the Hedera testnet through the demo OracleSwapAdapter, with the same grants, rate limits and revocation.
                Test assets only.
              </p>
            </div>
          </div>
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
          <span className="eyebrow">The operator / model boundary</span>
          <h2>Good fences. Clear permissions.</h2>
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
