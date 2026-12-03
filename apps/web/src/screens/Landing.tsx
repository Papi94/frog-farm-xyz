import Link from "next/link";
import { art, farmhands } from "@/art/manifest";
import { Brand } from "@/components/Brand";
import { HomeNetworkSwitch } from "@/components/HomeNetworkSwitch";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { Avatar, Status, TokenPair } from "@/components/ui";
import { features } from "@/config/features";

/** Public landing page: the prototype's hero, ownership strip, crew, how-it-works, farm preview and chain strip. */
export function Landing() {
  return (
    <>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <header className="public-header home-header">
        <Brand />
        <HomeNetworkSwitch />
        <nav className="public-nav" aria-label="Main navigation">
          <a href="#how-it-works">How it works</a>
          <Link href="/farmhands">Farmhands</Link>
          {features.demoMode && <span className="demo-tag ff-demo-tag">DEMO DATA</span>}
          <Link className="btn btn-secondary" href={features.demoMode ? "/farm" : "/connect"}>
            {features.demoMode ? "Demo farm" : "Connect wallet"}
          </Link>
        </nav>
      </header>
      <main id="main" className="landing-main" tabIndex={-1}>
        <section className="home-banner" aria-labelledby="home-title">
          <div className="landing-hero">
            <div className="hero-copy">
              <h1 id="home-title">
                <span>Your farm.</span>
                <span>Your rules.</span>
              </h1>
              <p className="hero-subhead">Run a Farmhand from your own vault.</p>
              <p>You choose which trades it can make and how much it can spend.</p>
              <div className="actions">
                <Link className="btn btn-primary" href={features.demoMode ? "/farm" : "/connect"}>
                  Enter the farm <Icon name="arrow" />
                </Link>
                <a className="text-link" href="#crew">Meet the crew</a>
              </div>
            </div>
            <picture className="hero-art">
              <source media="(min-width: 940px)" srcSet={art.homePanorama.src} width={art.homePanorama.width} height={art.homePanorama.height} />
              <img src={art.hero.src} alt={art.hero.alt} width={art.hero.width} height={art.hero.height} fetchPriority="high" />
            </picture>
          </div>
          <div className="home-panel">
            <section className="ownership-strip" aria-label="The ownership boundary">
              <div>
                <Icon name="wallet" />
                <span>
                  <strong>You own the vault</strong>
                  <small>Only you can withdraw funds.</small>
                </span>
              </div>
              <div>
                <Icon name="seed" />
                <span>
                  <strong>You set the permissions</strong>
                  <small>Choose the trades, budgets and expiry.</small>
                </span>
              </div>
              <div>
                <Icon name="shield" />
                <span>
                  <strong>Limits are enforced on-chain</strong>
                  <small>The vault checks every trade.</small>
                </span>
              </div>
            </section>
            <section className="home-crew" id="crew" aria-labelledby="crew-title">
              <h2 id="crew-title">A few good Farmhands.</h2>
              <ul className="home-crew-list">
                <li>
                  <Link className="home-crew-link" href="/farmhands">
                    <SpotArt asset={art.blueChipAtWork} className="home-crew-portrait" />
                    <span><strong>{farmhands["blue-chip"].name}</strong><small>Stock Trader · Base</small></span>
                    <Icon name="arrow" className="home-crew-arrow" />
                  </Link>
                </li>
                <li>
                  <Link className="home-crew-link" href="/farmhands">
                    <SpotArt asset={art.hashAtWork} className="home-crew-portrait" />
                    <span><strong>{farmhands.hash.name}</strong><small>Hedera testnet demo</small></span>
                    <Icon name="arrow" className="home-crew-arrow" />
                  </Link>
                </li>
                <li>
                  <Link className="home-crew-link" href="/permissions">
                    <SpotArt asset={art.customAgentFarmhand} className="home-crew-portrait" />
                    <span><strong>Bring your own agent</strong><small>Set operator permissions</small></span>
                    <Icon name="arrow" className="home-crew-arrow" />
                  </Link>
                </li>
              </ul>
            </section>
          </div>
        </section>
        <section className="landing-section how-section" id="how-it-works">
          <div className="section-heading">
            <div>
              <h2>How it works</h2>
            </div>
          </div>
          <div className="how-grid">
            <article className="how-step">
              <Icon name="wallet" />
              <h3>Create a vault</h3>
              <p>You control withdrawals, adapters, the token whitelist and permissions.</p>
            </article>
            <article className="how-step">
              <Icon name="seed" />
              <h3>Choose a Farmhand</h3>
              <p>Pick a strategy and tell it how to trade. Permissions are set separately.</p>
            </article>
            <article className="how-step">
              <Icon name="shield" />
              <h3>Grant permissions</h3>
              <p>Whitelist tokens with Chainlink bounds, then grant an exact route, spend caps, a rate limit and an expiry.</p>
            </article>
            <article className="how-step">
              <Icon name="book" />
              <h3>Review activity</h3>
              <p>See swaps, grants, rate-limit changes, revocations and owner calls on-chain.</p>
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
            <h2>Farm map</h2>
            <p>See your balances, assigned Farmhands and the trades left in each grant’s current window.</p>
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
              <p>Uniswap v3 and v4 swaps.</p>
            </span>
            <Status label="Available" kind="success" />
          </div>
          <div>
            <span className="chain-icon hedera">H</span>
            <span>
              <strong>Hedera testnet</strong>
              <p>Test tokens and an oracle-priced swap adapter.</p>
            </span>
            <Status label="Testnet demo" kind="info" />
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
