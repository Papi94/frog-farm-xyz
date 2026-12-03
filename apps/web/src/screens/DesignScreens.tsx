"use client";

/** Design routes, shown only with NEXT_PUBLIC_SHOW_DESIGN_ROUTES=true: style tile, component workshop, screen index. */

import Link from "next/link";
import { useState } from "react";
import { CUSTOM_ICONS, Icon } from "@/components/icons";
import {
  Authority,
  Avatar,
  BudgetMeter,
  ChainLabel,
  EmptyState,
  ExecutionsMeter,
  PageHeading,
  Passport,
  Receipt,
  Status,
  Switch,
  TokenPair,
} from "@/components/ui";
import { visibleScreens } from "@/config/routes";

const SWATCHES: [string, string, "dark" | "light"][] = [
  ["Paper", "#F6F3E8", "dark"],
  ["Forest", "#173B28", "light"],
  ["Leaf", "#6E8A4C", "light"],
  ["Wheat", "#EBCF7B", "dark"],
  ["Clay", "#A15B43", "light"],
  ["Base", "#2758F6", "light"],
];

export function StyleScreen() {
  return (
    <>
      <PageHeading
        eyebrow="The field guide"
        title="A little retro. A lot of care."
        description="A compact style tile for the Frog Farm interface and its artwork."
        actions={
          <Link className="btn btn-secondary" href="/components">
            Open component workshop
          </Link>
        }
      />
      <div className="ws-palette">
        {SWATCHES.map(([name, color, tone]) => (
          <div key={name} className={`ws-swatch ws-swatch-${tone}`} style={{ background: color }}>
            <strong>{name}</strong>
            <span>{color}</span>
          </div>
        ))}
      </div>
      <div className="grid-2">
        <section className="card ws-type-sample">
          <div className="eyebrow">TYPOGRAPHY</div>
          <h2>
            Your farm.
            <br />
            Your rules.
          </h2>
          <p>Warm, sturdy display lettering paired with readable interface text. Numeric values and identifiers stay crisp.</p>
          <div className="mono">STOCK TRADER / v1.0.0 / BASE</div>
          <p className="small muted">Display: TeX Gyre Bonum (GUST licence). Body: Trebuchet MS. Metadata: Courier New.</p>
        </section>
        <section className="card">
          <div className="eyebrow">SPACING &amp; SHAPE</div>
          <h2>Space to tend the details.</h2>
          <div className="ws-space-scale">
            {[4, 8, 12, 16, 24, 32, 48].map((n) => (
              <div key={n}>
                <span style={{ width: n }} />
                <code>{n}</code>
              </div>
            ))}
          </div>
          <p>Thin forest borders, 8 px corners, and small solid button shadows.</p>
        </section>
        <section className="card">
          <div className="eyebrow">COMPONENT STATES</div>
          <h2>Buttons, at a glance.</h2>
          <div className="ws-button-states">
            <div>
              <button type="button" className="btn btn-primary">
                Default
              </button>
              <span>Default</span>
            </div>
            <div>
              <button type="button" className="btn btn-primary ws-force-hover">
                Hover
              </button>
              <span>Hover</span>
            </div>
            <div>
              <button type="button" className="btn btn-primary ws-force-active">
                Active
              </button>
              <span>Pressed</span>
            </div>
            <div>
              <button type="button" className="btn btn-primary" disabled>
                Disabled
              </button>
              <span>Disabled</span>
            </div>
          </div>
          <div className="actions">
            <Status label="Active" kind="success" />
            <Status label="Idle" />
            <Status label="Revoked" kind="danger" />
            <Status label="Expired" kind="warning" />
          </div>
        </section>
        <section className="card">
          <div className="eyebrow">CHARACTER SYSTEM</div>
          <h2>Different faces. One farm.</h2>
          <div className="ws-avatar-tile">
            <Avatar status={{ label: "Active", kind: "success" }} />
            <Avatar farmhand="hash" status={{ label: "Testnet demo", kind: "info" }} />
          </div>
          <p>Square portraits crop into a consistent frame. Template, version and permissions stay explicit.</p>
        </section>
      </div>
    </>
  );
}

export function ComponentsScreen() {
  const [on, setOn] = useState(false);
  return (
    <>
      <PageHeading eyebrow="Frog Farm / component workshop" title="Made for this patch of DeFi." description="The shared components used across the app, with sample props." />
      <div className="pf-kit-grid">
        <section className="pf-kit-section">
          <header>
            <p className="eyebrow">Farmhand passport</p>
            <h2>A face with a clear identity.</h2>
          </header>
          <div className="pf-kit-content">
            <Passport farmhand="blue-chip" status={{ label: "Available", kind: "success" }} compact />
            <div className="pf-avatar-specimens">
              <Avatar size="sm" />
              <Avatar status={{ label: "Active", kind: "success" }} />
              <Avatar farmhand="hash" size="lg" status={{ label: "Testnet demo", kind: "info" }} />
            </div>
          </div>
        </section>
        <section className="pf-kit-section">
          <header>
            <p className="eyebrow">Token direction, spend and rate limit</p>
            <h2>The limit should be legible.</h2>
          </header>
          <div className="pf-kit-content">
            <div className="pf-kit-token-row">
              <TokenPair from="USDC" to="NVDAc" />
              <ChainLabel name="Base" />
            </div>
            <BudgetMeter used={250_000_000n} limit={1_000_000_000n} decimals={6} symbol="USDC" />
            <BudgetMeter used={300_000_000n} limit={250_000_000n} decimals={6} symbol="USDC" label="Over-limit specimen" />
            <ExecutionsMeter remaining={3n} max={4} windowSeconds={21_600} windowResetsAt={1_796_395_320n} nowSeconds={1_796_381_400n} />
          </div>
        </section>
        <section className="pf-kit-section">
          <header>
            <p className="eyebrow">Status &amp; boundaries</p>
            <h2>No guessing what happened.</h2>
          </header>
          <div className="pf-kit-content">
            <div className="pf-status-specimens">
              <Status label="Active" kind="success" />
              <Status label="Idle" />
              <Status label="Revoked" kind="danger" />
              <Status label="Expired" kind="warning" />
              <Status label="Proposed" kind="info" />
            </div>
            <Authority />
            <Switch label="Switch specimen" description="A styled native checkbox." checked={on} onChange={setOn} />
          </div>
        </section>
        <section className="pf-kit-section">
          <header>
            <p className="eyebrow">Transaction receipt</p>
            <h2>The details before the signature.</h2>
          </header>
          <div className="pf-kit-content">
            <Receipt
              title="Withdraw to the owner"
              rows={[
                ["From", "Clover Field · Base"],
                ["Amount", "250 USDC"],
                ["Destination", "0xde30…0ae7"],
                ["Grant changes", "None"],
              ]}
              footer="Component example. No funds move."
            />
          </div>
        </section>
        <section className="pf-kit-section pf-kit-wide">
          <header>
            <p className="eyebrow">Spot illustrations</p>
            <h2>A little character, with a purpose.</h2>
          </header>
          <div className="pf-kit-content pf-spot-specimens">
            <EmptyState title="A field of possibility." description="Your vault is ready. Choose a Farmhand and set its job." />
            <EmptyState eyebrow="Owner permission" title="The gate is yours to open." description="Enable an adapter, then grant the exact actions allowed." art="permission-gate" />
          </div>
        </section>
        <section className="pf-kit-section pf-kit-wide">
          <header>
            <p className="eyebrow">Custom SVG icon family</p>
            <h2>Drawn from the same field.</h2>
          </header>
          <div className="pf-kit-content">
            <div className="pf-icon-specimens">
              {CUSTOM_ICONS.map((name) => (
                <div key={name}>
                  <Icon name={name} />
                  <code>{name}</code>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    </>
  );
}

export function IndexScreen() {
  return (
    <>
      <PageHeading eyebrow="Frog Farm / UI v0.2" title="Every corner of the farm." description="Every screen in the app." />
      <div className="index-grid">
        {visibleScreens.map((s) => (
          <Link key={s.path} className="index-card" href={s.path}>
            <Icon name={s.icon} />
            <h2>{s.title}</h2>
            <p>{s.description}</p>
            <code>{s.path}</code>
          </Link>
        ))}
      </div>
    </>
  );
}
