import Link from "next/link";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { docsArt } from "./art";
import { getAdjacentLiveChapters } from "./catalog";
import type { DocChapter } from "./content";
import { MarkdownBody } from "./MarkdownBody";

export function DocsChapterView({ chapter }: { chapter: DocChapter }) {
  const artAsset = chapter.art ? docsArt[chapter.art] : undefined;
  const { prev, next } = getAdjacentLiveChapters(chapter.slug);
  const topHeadings = chapter.headings.filter((h) => h.level === 2);

  return (
    <article className="docs-article">
      <header className="docs-chapter-hero">
        <div className="docs-chapter-hero-copy">
          <div className="docs-chapter-meta">
            <span className="docs-kicker">{chapter.eyebrow}</span>
            {chapter.statusTag === "soon" && <span className="docs-soon-pill">Coming soon</span>}
            {chapter.statusTag === "hold" && <span className="docs-hold-pill">On hold</span>}
            <span className="docs-readtime">
              <Icon name="clock" /> {chapter.readTime}
            </span>
          </div>
          <h1>{chapter.title}</h1>
          <p className="docs-chapter-summary">{chapter.summary}</p>

          {topHeadings.length > 0 && (
            <nav className="docs-on-page" aria-label="On this page">
              <span className="docs-on-page-label">On this page:</span>
              <div className="docs-on-page-links">
                {topHeadings.map((heading) => (
                  <a key={heading.id} href={`#${heading.id}`} className="docs-jump-pill">
                    {heading.text}
                  </a>
                ))}
              </div>
            </nav>
          )}
        </div>

        {artAsset && (
          <figure className="docs-chapter-art-wrap">
            <SpotArt asset={artAsset} className="docs-chapter-art" />
          </figure>
        )}
      </header>

      <MarkdownBody blocks={chapter.blocks} />

      <footer className="docs-chapter-footer">
        <div className="docs-pager" aria-label="Chapter navigation">
          {prev ? (
            <Link href={`/docs/${prev.slug}`} className="docs-pager-card">
              <small>Previous chapter</small>
              <strong>{prev.title}</strong>
            </Link>
          ) : (
            <Link href="/docs" className="docs-pager-card">
              <small>Back to index</small>
              <strong>Field Guide cover</strong>
            </Link>
          )}

          {next ? (
            <Link href={`/docs/${next.slug}`} className="docs-pager-card is-next">
              <small>Next chapter</small>
              <strong>
                {next.title} <Icon name="arrow" />
              </strong>
            </Link>
          ) : (
            <Link href="/docs" className="docs-pager-card is-next">
              <small>All chapters</small>
              <strong>
                Field Guide cover <Icon name="arrow" />
              </strong>
            </Link>
          )}
        </div>

        {chapter.ctaHref && chapter.ctaLabel && (
          <div className="docs-try-strip">
            <p>Want to see it live on a testnet?</p>
            <Link href={chapter.ctaHref} className="game-btn game-btn-gold game-btn-sm">
              {chapter.ctaLabel} <Icon name="arrow" />
            </Link>
          </div>
        )}
      </footer>
    </article>
  );
}
