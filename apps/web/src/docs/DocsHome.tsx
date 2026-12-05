import Link from "next/link";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { docsArt } from "./art";
import { DOCS_CATALOG, DOCS_SECTIONS, LIVE_CHAPTERS } from "./catalog";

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
            Plain guides to your vault, your own agent, ready-made Farmhands, on-chain permissions, and
            protections. Every rule is written in plain words and paired with interactive diagrams.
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

      <section className="docs-cover-section" aria-labelledby="docs-map-heading">
        <div className="docs-section-head">
          <h2 id="docs-map-heading">All guides</h2>
          <p>Every topic from creating your vault to networks, terms, and FAQ.</p>
        </div>

        <div className="docs-map-grid">
          {DOCS_SECTIONS.map((section) => {
            const items = DOCS_CATALOG.filter((item) => item.section === section.id);
            return (
              <div key={section.id} className="docs-map-card">
                <h3>{section.title}</h3>
                <ol className="docs-map-list">
                  {items.map((item) => {
                    const num = String(item.order).padStart(2, "0");
                    return (
                      <li key={item.slug} className={item.status === "live" ? "is-live" : "is-planned"}>
                        {item.status === "live" ? (
                          <Link href={`/docs/${item.slug}`} className="docs-map-row">
                            <span className="docs-map-num">{num}</span>
                            <span className="docs-map-meta">
                              <strong>{item.title}</strong>
                              <small>{item.summary}</small>
                            </span>
                            <span className={`docs-map-status ${item.comingSoon ? "is-soon" : "is-live"}`}>
                              {item.comingSoon ? "Coming soon" : "Read"}
                            </span>
                          </Link>
                        ) : (
                          <div className="docs-map-row">
                            <span className="docs-map-num">{num}</span>
                            <span className="docs-map-meta">
                              <strong>{item.title}</strong>
                              <small>{item.summary}</small>
                            </span>
                            <span className={`docs-map-status ${item.comingSoon ? "is-soon" : ""}`}>
                              {item.comingSoon ? "Coming soon" : "Drafting"}
                            </span>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ol>
              </div>
            );
          })}
        </div>
      </section>
    </article>
  );
}
