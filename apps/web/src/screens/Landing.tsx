import Link from "next/link";
import { art } from "@/art/manifest";
import { Brand } from "@/components/Brand";
import { Icon } from "@/components/icons";
import { Avatar, ChainLabel, Status, TokenPair } from "@/components/ui";
import { features } from "@/config/features";

/** Public landing page: the prototype's hero, ownership strip, crew, how-it-works, farm preview and chain strip. */
export function Landing() {
  return (
    <>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <header className="public-header">
        <Brand />
        <nav className="public-nav" aria-label="Main navigation">
          <a href="#how-it-works">How it works</a>
          <Link href="/farmhands">Farmhands</Link>
          {features.demoMode && <span className="demo-tag ff-demo-tag">DEMO DATA</span>}
          <Link className="btn btn-secondary" href="/connect">
            {features.demoMode ? "Open the demo farm" : "Connect wallet"}
          </Link>
        </nav>
      </header>
      <main id="main" className="landing-main" tabIndex={-1}>
        <section className="landing-hero">
          <div className="hero-copy">
            <p className="eyebrow">
              <Icon name="seed" /> A new season of DeFi
            </p>
            <h1>
              <span>Your farm.</span>
              <span>Your rules.</span>
            </h1>
            <p className="hero-subhead">
              Your keys. Your funds.
              <br />
              Delegated actions only.
            </p>
            <p>A few good Farmhands, a field of your own, and clear limits on every job.</p>
            <div className="actions">
              <Link className="btn btn-wheat" href={features.demoMode ? "/farm" : "/connect"}>
                Enter the farm
              </Link>
              <Link className="text-link" href="/farmhands">
                Meet the crew
              </Link>
            </div>
            <div className="hero-footnote">
              <span className="base-mark">−</span> BASE FIRST · HEDERA TESTNET DEMO
            </div>
          </div>
          <figure className="hero-art" style={{ margin: 0 }}>
            {/* eslint-disable-next-line @next/next/no-img-element -- hero art, cropped by CSS */}
            <img src={art.hero.src} alt={art.hero.alt} width={art.hero.width} height={art.hero.height} fetchPriority="high" />
            <figcaption className="art-caption">
              <Icon name="shield" /> GOOD FENCES. CLEAR PERMISSIONS.
            </figcaption>
          </figure>
        </section>
        <section className="ownership-strip" aria-label="The ownership boundary">
          <div>
            <Icon name="wallet" />
            <span>
              <strong>You own the vault.</strong>
              <small>The funds stay in your field.</small>
            </span>
          </div>
          <div>
            <Icon name="seed" />
            <span>
              <strong>Your Farmhands do the work.</strong>
              <small>Only the actions you grant, as often as you allow.</small>
            </span>
          </div>
          <div>
            <Icon name="shield" />
            <span>
              <strong>The vault enforces the limits.</strong>
              <small>Checked on-chain at every execution.</small>
            </span>
          </div>
        </section>
        <section className="landing-section" id="crew">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Meet your crew</p>
              <h2>A few good Farmhands.</h2>
              <p>Different faces. Clear jobs. Your permissions.</p>
            </div>
            <Link className="text-link" href="/farmhands">
              Explore the Farmhands
            </Link>
          </div>
          <div className="crew-grid">
            <article className="crew-card">
              <div className="crew-art">
                {/* eslint-disable-next-line @next/next/no-img-element -- portrait art */}
                <img src={art.blueChip.src} alt={art.blueChip.alt} loading="lazy" />
                <span className="badge">THE MARKET HAND</span>
              </div>
              <div className="crew-copy">
                <div className="crew-name">
                  <h3>Blue Chip</h3>
                  <ChainLabel name="Base" />
                </div>
                <p className="mono">STOCK TRADER / v1.0.0</p>
                <p>Tends USDC and Coinbase stock tokens such as NVDAc, one permitted swap at a time.</p>
                <Link className="text-link" href="/configure">
                  Give Blue Chip a job
                </Link>
              </div>
            </article>
            <article className="crew-card">
              <div className="crew-art">
                {/* eslint-disable-next-line @next/next/no-img-element -- portrait art */}
                <img src={art.hash.src} alt={art.hash.alt} loading="lazy" />
                <span className="badge">TESTNET DEMO</span>
              </div>
              <div className="crew-copy">
                <div className="crew-name">
                  <h3>Hash</h3>
                  <Status label="Testnet demo" kind="info" />
                </div>
                <p className="mono">CRYPTO TRADER / HEDERA TESTNET</p>
                <p>Swaps tWBTC and tUSDC on the Hedera testnet, with the same vault permissions and revocation.</p>
                <Link className="text-link" href="/farmhands">
                  Meet Hash
                </Link>
              </div>
            </article>
            <article className="crew-card">
              <div className="crew-art crew-custom">
                <div className="portrait-outline">
                  <Icon name="upload" />
                </div>
                <span className="placeholder-label">YOUR CUSTOM PORTRAIT</span>
              </div>
              <div className="crew-copy">
                <div className="crew-name">
                  <h3>A familiar face.</h3>
                </div>
                <p className="mono">YOUR ART / SAME PERMISSIONS</p>
                <p>Give your Farmhand a look of its own. Its template, version and limits stay in view.</p>
                <Link className="text-link" href="/farmhands">
                  Make it your own
                </Link>
              </div>
            </article>
          </div>
        </section>
        <section className="landing-section how-section" id="how-it-works">
          <div className="section-heading">
            <div>
              <p className="eyebrow">How the farm works</p>
              <h2>You set the boundaries.</h2>
              <p>The farmer keeps the keys. The crew gets a specific job.</p>
            </div>
          </div>
          <div className="how-grid">
            <article className="how-step">
              <Icon name="wallet" />
              <h3>Plant your field.</h3>
              <p>Create a vault you own. You control withdrawals, adapters, the token whitelist, grants and revocation.</p>
            </article>
            <article className="how-step">
              <Icon name="seed" />
              <h3>Choose a Farmhand.</h3>
              <p>Pick a versioned strategy template and set its operating parameters. These instructions grant no authority.</p>
            </article>
            <article className="how-step">
              <Icon name="shield" />
              <h3>Set the fence.</h3>
              <p>Whitelist tokens with Chainlink bounds, then grant an exact route, spend caps, a rate limit and an expiry.</p>
            </article>
            <article className="how-step">
              <Icon name="book" />
              <h3>Check the journal.</h3>
              <p>Every swap, grant, rate limit, revocation and owner call is an on-chain event you can inspect.</p>
            </article>
          </div>
        </section>
        <section className="landing-section farm-preview-section">
          <div className="farm-preview-art">
            {/* eslint-disable-next-line @next/next/no-img-element -- map art */}
            <img src={art.farmMap.src} alt={art.farmMap.alt} loading="lazy" />
            <div className="preview-field-label">
              <Avatar size="sm" />
              <div>
                <strong>Your field</strong>
                <small>Your vault · your Farmhand · your limits</small>
              </div>
              <Status label="Active" kind="success" />
            </div>
          </div>
          <div className="farm-preview-copy">
            <p className="eyebrow">A place for every vault</p>
            <h2>
              The whole farm.
              <br />
              At a glance.
            </h2>
            <p>See your funds, your crew and the health of every grant, including how many executions each Farmhand has left this window.</p>
            <p>
              <TokenPair from="USDC" to="NVDAc" size="sm" />
            </p>
            <p>Revoking permission stops every later execution. Your funds remain in the vault you own.</p>
            <div className="actions">
              <Link className="btn btn-primary" href="/farm">
                {features.demoMode ? "Explore the demo farm" : "Open your farm"}
              </Link>
              <Link className="text-link" href="/activity">
                Read the journal
              </Link>
            </div>
          </div>
        </section>
        <section className="chain-strip" aria-label="Chain availability">
          <div>
            <span className="chain-icon">−</span>
            <span>
              <strong>Base</strong>
              <p>First field. Uniswap v3 and v4 typed swaps.</p>
            </span>
            <Status label="Available" kind="success" />
          </div>
          <div>
            <span className="chain-icon hedera">H</span>
            <span>
              <strong>Hedera testnet</strong>
              <p>Separate deployment. Demo tokens and an oracle-priced demo adapter.</p>
            </span>
            <Status label="Testnet demo" kind="info" />
          </div>
        </section>
        <section className="landing-cta">
          <p className="eyebrow">A little work, on your terms</p>
          <h2>Make yourself at home.</h2>
          <p>Your Farmhand works within the limits. You remain the owner.</p>
          <div className="actions">
            <Link className="btn btn-wheat" href={features.demoMode ? "/farm" : "/connect"}>
              Start your farm
            </Link>
          </div>
        </section>
      </main>
      <footer className="public-footer">
        <div>
          <Brand />
          <small>YOUR KEYS. YOUR FUNDS.</small>
        </div>
        <nav aria-label="Footer navigation">
          <Link href="/farm">Farm map</Link>
          <Link href="/states">UI states</Link>
          <Link href="/settings">Settings</Link>
          {features.showDesignRoutes && <Link href="/index">All screens</Link>}
        </nav>
        <small>{features.demoMode ? "DEMO DATA / UI v0.2" : "FROG FARM / UI v0.2"}</small>
      </footer>
    </>
  );
}
