"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { Icon } from "@/components/icons";
import { DOCS_CATALOG, DOCS_SECTIONS } from "./catalog";

function GuideNavList({
  currentSlug,
  onNavigate,
}: {
  currentSlug: string | null;
  onNavigate?: () => void;
}) {
  return (
    <div className="docs-nav-groups">
      <Link
        href="/docs"
        onClick={onNavigate}
        className={`docs-nav-cover-link ${currentSlug === null ? "is-active" : ""}`}
        aria-current={currentSlug === null ? "page" : undefined}
      >
        <Icon name="journal" />
        <span>Overview</span>
      </Link>

      {DOCS_SECTIONS.map((section) => {
        const items = DOCS_CATALOG.filter((item) => item.section === section.id);
        return (
          <div key={section.id} className="docs-nav-group">
            <p className="docs-nav-group-title">{section.title}</p>
            <ul className="docs-nav-list">
              {items.map((item) => {
                const active = currentSlug === item.slug;
                const num = String(item.order).padStart(2, "0");
                if (item.status === "live") {
                  return (
                    <li key={item.slug}>
                      <Link
                        href={`/docs/${item.slug}`}
                        onClick={onNavigate}
                        className={`docs-nav-link ${active ? "is-active" : ""}`}
                        aria-current={active ? "page" : undefined}
                      >
                        <span className="docs-nav-num" aria-hidden="true">
                          {num}
                        </span>
                        <span className="docs-nav-text">{item.title}</span>
                        {item.comingSoon && <span className="docs-nav-tag is-soon">Soon</span>}
                      </Link>
                    </li>
                  );
                }
                return (
                  <li key={item.slug}>
                    <span className="docs-nav-planned">
                      <span className="docs-nav-num" aria-hidden="true">
                        {num}
                      </span>
                      <span className="docs-nav-text">{item.title}</span>
                      <span className={`docs-nav-tag ${item.comingSoon ? "is-soon" : ""}`}>
                        {item.comingSoon ? "Soon" : "Next"}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

/** Two-column docs layout inside the app sheet, with a collapsible mobile menu. */
export function DocsShell({
  currentSlug,
  currentTitle = "Overview",
  children,
}: {
  currentSlug: string | null;
  currentTitle?: string;
  children?: ReactNode;
}) {
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <div className="docs-layout">
      {/* Mobile collapsible navigation bar */}
      <div className="docs-mobile-bar">
        <button
          type="button"
          className="docs-mobile-toggle"
          aria-expanded={mobileOpen}
          aria-controls="docs-mobile-drawer"
          onClick={() => setMobileOpen((prev) => !prev)}
        >
          <span className="docs-mobile-toggle-left">
            <Icon name="journal" />
            <span>
              <small>Docs</small>
              <strong>{currentTitle}</strong>
            </span>
          </span>
          <span className="docs-mobile-toggle-pill">
            {mobileOpen ? "Hide menu" : "All guides"}
            <Icon name={mobileOpen ? "close" : "chevron"} />
          </span>
        </button>

        {mobileOpen && (
          <nav id="docs-mobile-drawer" className="docs-mobile-drawer" aria-label="Docs navigation">
            <GuideNavList currentSlug={currentSlug} onNavigate={() => setMobileOpen(false)} />
          </nav>
        )}
      </div>

      {/* Desktop left docs navigation */}
      <aside className="docs-index-rail" aria-label="Docs navigation">
        <div className="docs-bookplate">
          <div className="docs-bookplate-head">
            <span className="docs-bookplate-seal" aria-hidden="true">
              <Icon name="sprout" />
            </span>
            <div>
              <p className="docs-bookplate-kicker">Frog Farm</p>
              <strong className="docs-bookplate-title">Docs</strong>
            </div>
          </div>

          <nav aria-label="Docs pages">
            <GuideNavList currentSlug={currentSlug} />
          </nav>

          <div className="docs-bookplate-foot">
            <Link href="/" className="game-btn game-btn-wood game-btn-sm game-btn-block">
              <Icon name="arrow" /> Back to app
            </Link>
          </div>
        </div>
      </aside>

      {/* Main reading column */}
      <div className="docs-page-col">{children}</div>
    </div>
  );
}
