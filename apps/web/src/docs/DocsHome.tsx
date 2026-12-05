import Link from "next/link";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { docsArt } from "./art";
import { LIVE_CHAPTERS } from "./catalog";

export function DocsHome() {
  const featured = LIVE_CHAPTERS.filter((item) => item.featured);

  return (
    <article className="docs-cover">
      <header className="docs-cover-hero">
        <div className="docs-cover-copy">
          <p className="docs-kicker">
            <Icon name="journal" /> Frog Farm Docs
          </p>
          <h1>How Frog Farm works</h1>
          <p className="docs-cover-lead">
            How your vault, your agent and your limits work.
          </p>
          <p className="docs-cover-risk">
            <Icon name="shield" /> Agents can lose money. Your vault limits how much.
          </p>
          <div className="docs-cover-actions">
            <Link href="/docs/what-frog-farm-is" className="game-btn game-btn-gold">
              What Frog Farm is <Icon name="arrow" />
            </Link>
            <Link href="/docs/bring-your-own-agent" className="game-btn game-btn-wood">
              Bring your own agent
            </Link>
          </div>
        </div>

        <figure className="docs-cover-art-wrap">
          <SpotArt asset={docsArt.docsCover} className="docs-cover-art" />
        </figure>
      </header>

      <section className="docs-cover-section" aria-labelledby="docs-ready-heading">
        <div className="docs-section-head">
          <h2 id="docs-ready-heading">Start here</h2>
          <p>Four guides to set up your vault and connect an agent.</p>
        </div>

        <div className="docs-featured-grid">
          {featured.map((item) => {
            const artAsset = item.art ? docsArt[item.art] : undefined;
            return (
              <Link key={item.slug} href={`/docs/${item.slug}`} className="docs-featured-card">
                <div className="docs-featured-top">
                  <span className="docs-chapter-badge">Guide {item.order}</span>
                  {item.vizLabel && <span className="docs-viz-pill">{item.vizLabel}</span>}
                </div>
                <div className="docs-featured-body">
                  <div>
                    <h3>{item.title}</h3>
                    <p>{item.summary}</p>
                  </div>
                  {artAsset && <SpotArt asset={artAsset} className="docs-featured-art" />}
                </div>
                <span className="docs-featured-cta">
                  Read guide <Icon name="arrow" />
                </span>
              </Link>
            );
          })}
        </div>
      </section>
    </article>
  );
}
