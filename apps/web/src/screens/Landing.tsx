import Link from "next/link";
import { art } from "@/art/manifest";
import { Brand } from "@/components/Brand";
import { HomeNetworkSwitch } from "@/components/HomeNetworkSwitch";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { TrustStrip } from "@/components/TrustStrip";
import { Status } from "@/components/ui";
import { chainConfigs } from "@/config/chains";

/** Public landing page aligned with Frog Farm's bring-your-own-agent positioning. */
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
          <Link href="/agents">Agents</Link>
          <Link href="/agents/templates">Templates</Link>
          <Link href="/farmhands">Ready-made agents</Link>
          <Link className="btn btn-secondary" href="/connect">Connect wallet</Link>
        </nav>
      </header>
      <main id="main" className="landing-main home-scene" tabIndex={-1}>
        <section className="home-banner" aria-labelledby="home-title">
          <div className="landing-hero">
            <div className="hero-copy">
              <h1 id="home-title">
                <span>Bring your own agent.</span>
                <span>Keep your vault.</span>
              </h1>
              <p className="hero-subhead">Your money stays in your vault. Your agent gets limited, revocable permissions enforced on-chain.</p>
              <p>Connect OpenCode, Claude Code, or your own custom runner on testnet, or try a ready-made agent.</p>
              <div className="actions">
                <Link className="btn btn-primary" href="/agents/pair">
                  Connect your agent on testnet <Icon name="arrow" />
                </Link>
                <Link className="text-link home-crew-jump" href="/farmhands">
                  Try a ready-made agent <Icon name="arrow" />
                </Link>
              </div>
            </div>
            <picture className="hero-art">
              <source media="(min-width: 940px)" srcSet={art.homePanorama.src} width={art.homePanorama.width} height={art.homePanorama.height} />
              <img src={art.hero.src} alt={art.hero.alt} width={art.hero.width} height={art.hero.height} fetchPriority="high" />
            </picture>
          </div>
          <div className="home-panel">
            <TrustStrip compact />
            <section className="home-crew" id="crew" aria-labelledby="crew-title">
              <h2 id="crew-title">Your own agent, or ready-made examples.</h2>
              <ul className="home-crew-list">
                <li>
                  <Link className="home-crew-link" href="/agents/templates">
                    <SpotArt asset={art.customAgentFarmhand} className="home-crew-portrait" />
                    <span><strong>Bring your own agent</strong><small>OpenCode & Claude Code templates</small></span>
                    <Icon name="arrow" className="home-crew-arrow" />
                  </Link>
                </li>
                <li>
                  <Link className="home-crew-link" href="/farmhands?farmhand=weathervane">
                    <SpotArt asset={art.weathervane} className="home-crew-portrait" />
                    <span><strong>Weathervane</strong><small>Ready-made agent · 50-day trend</small></span>
                    <Icon name="arrow" className="home-crew-arrow" />
                  </Link>
                </li>
                <li>
                  <Link className="home-crew-link" href="/farmhands?farmhand=trench-digger">
                    <SpotArt asset={art.trenchDigger} className="home-crew-portrait" />
                    <span><strong>Trench Digger</strong><small>Ready-made agent · Dip buyer</small></span>
                    <Icon name="arrow" className="home-crew-arrow" />
                  </Link>
                </li>
              </ul>
            </section>
          </div>
        </section>
        <section className="home-how" id="how-it-works">
          <h2>How it works</h2>
          <div className="how-grid">
            <article className="how-step">
              <span className="home-step-icon"><Icon name="permit" /></span>
              <h3>Pair your agent</h3>
              <p>Link OpenCode, Claude Code, or any custom runner with a signed pairing link and 4-word check.</p>
            </article>
            <article className="how-step">
              <span className="home-step-icon"><Icon name="shield" /></span>
              <h3>Set its limits</h3>
              <p>Sign per-trade caps, total budget, rate windows, expiry, and Chainlink price checks on-chain.</p>
            </article>
            <article className="how-step">
              <span className="home-step-icon"><Icon name="book" /></span>
              <h3>Watch it trade with signed reports</h3>
              <p>Every check-in report is signed and verified in your browser alongside on-chain swaps.</p>
            </article>
            <article className="how-step">
              <span className="home-step-icon"><Icon name="lock" /></span>
              <h3>Revoke anytime</h3>
              <p>Only your owner wallet can withdraw funds or stop an agent permanently on-chain.</p>
            </article>
          </div>
        </section>
        <section className="chain-strip" aria-label="Chain availability">
          {chainConfigs.map((chain) => {
            const isBase = chain.id === 8453 || chain.id === 84532;
            return (
              <div key={chain.id}>
                <span className={`chain-icon ${isBase ? "" : "hedera"}`} aria-hidden="true">{isBase ? "−" : "H"}</span>
                <span>
                  <strong>{chain.name}</strong>
                  <p>{chain.factory ? (chain.routeUnavailable ?? (chain.adapters.some(({ kind }) => kind === "oracle-swap")
                    ? "Vaults, test tokens and an oracle-priced adapter."
                    : chain.testnet && chain.uniswapV3?.pools.length ? "Vaults, test tokens and a Uniswap v3 pool." : "Vaults and test tokens."))
                    : `Not deployed on ${chain.name} yet`}</p>
                </span>
                {chain.factory && <Status label={chain.testnet ? "Live testnet" : "Deployed"} kind="info" />}
              </div>
            );
          })}
        </section>
      </main>
      <footer className="public-footer">
        <div>
          <Brand />
          <small>YOUR KEYS. YOUR VAULT.</small>
        </div>
        <nav aria-label="Footer navigation">
          <Link href="/agents">Agents</Link>
          <Link href="/agents/templates">Templates</Link>
          <Link href="/settings">Settings</Link>
        </nav>
        <small>FROG FARM</small>
      </footer>
    </>
  );
}
