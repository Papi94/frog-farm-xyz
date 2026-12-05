"use client";

/**
 * Frog Farm component kit, ported from the staged UI's FF.ui helpers (v0.2 components.js) to React. Class names match
 * the ported CSS in src/styles. Components render plain text; nothing here signs or changes vault state.
 */

import Link from "next/link";
import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { formatUnits } from "viem";
import { art, farmhands, type FarmhandId } from "@/art/manifest";
import type { ChainConfig } from "@/config/chains";
import { dialogTabTarget } from "@/lib/dialogFocus";
import { registerOpenDialog } from "@/lib/openDialogs";
import { formatUtc, shortAddress } from "@/lib/format";
import type { TxState } from "@/lib/tx";
import { windowProgress } from "@/lib/windowProgress";
import { Icon, type IconName } from "./icons";
import { SpotArt } from "./SpotArt";

export { Icon };

export type StatusKind = "success" | "warning" | "danger" | "info" | "neutral";

export function explorerUrl(config: ChainConfig, kind: "tx" | "address", value: string): string | undefined {
  const base = config.chain.blockExplorers?.default.url;
  return base ? `${base.replace(/\/$/, "")}/${kind}/${value}` : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// Text, identity and status
// ---------------------------------------------------------------------------------------------------------------------

/** Status with text, shape, and colour together (never colour alone). */
export function Status({ label, kind = "neutral" }: { label: string; kind?: StatusKind }) {
  return (
    <span className={`badge pf-status badge-${kind}`}>
      <span className="pf-status-mark" aria-hidden="true" />
      {label}
    </span>
  );
}

export function ChainLabel({ name, future = false, testnet = false }: { name: string; future?: boolean; testnet?: boolean }) {
  const base = name === "Base";
  return (
    <span className={`pf-chain ${future ? "pf-chain-future" : ""}`}>
      <span className={`pf-chain-symbol ${base ? "pf-chain-base" : ""}`} aria-hidden="true">
        {base ? "−" : name.slice(0, 1)}
      </span>
      <span>{name}</span>
      {future && <small>Coming soon</small>}
      {testnet && !future && <small>Testnet</small>}
    </span>
  );
}

/** Copyable address: shortened for reading, full in the title, copy button, and explorer link. */
export function AddressText({ config, address, full = false }: { config?: ChainConfig; address: string; full?: boolean }) {
  const [copied, setCopied] = useState(false);
  const url = config ? explorerUrl(config, "address", address) : undefined;
  const label = full ? address : shortAddress(address);
  return (
    <span className="ff-address">
      {url ? (
        <a className="mono" href={url} target="_blank" rel="noreferrer" title={address}>
          {label}
        </a>
      ) : (
        <span className="mono" title={address}>
          {label}
        </span>
      )}
      <button
        type="button"
        className="ff-copy"
        aria-label={copied ? "Copied" : `Copy ${address}`}
        title={copied ? "Copied" : "Copy full address"}
        onClick={async () => {
          await navigator.clipboard?.writeText(address);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        <Icon name={copied ? "check" : "copy"} />
      </button>
    </span>
  );
}

const STABLE = new Set(["USDC", "TUSDC"]);

export function TokenChip({ symbol, size = "md" }: { symbol: string; size?: "sm" | "md" }) {
  const stable = STABLE.has(symbol.toUpperCase());
  return (
    <span className={`pf-token pf-token-${size}`}>
      <span className={`pf-token-symbol ${stable ? "pf-token-usdc" : "ff-token-asset"}`} aria-hidden="true">
        {stable ? "$" : symbol.replace(/^t/, "").slice(0, 1).toUpperCase()}
      </span>
      <span>{symbol}</span>
    </span>
  );
}

export function TokenPair({ from, to, size = "md" }: { from: string; to: string; size?: "sm" | "md" }) {
  return (
    <span className="pf-token-pair">
      <TokenChip symbol={from} size={size} />
      <span className="pf-pair-direction" aria-hidden="true">
        <Icon name="chevron" />
      </span>
      <span className="sr-only">to</span>
      <TokenChip symbol={to} size={size} />
    </span>
  );
}

export function Avatar({
  farmhand = "blue-chip",
  size = "md",
  status,
  src,
  alt,
}: {
  farmhand?: FarmhandId;
  size?: "sm" | "md" | "lg";
  status?: { label: string; kind: StatusKind };
  src?: string;
  alt?: string;
}) {
  const f = farmhands[farmhand];
  const image = src ?? (size === "lg" ? f.portrait.src : f.avatar.src);
  return (
    <span className={`pf-avatar pf-avatar-${size}`}>
      {/* eslint-disable-next-line @next/next/no-img-element -- static art, sized by CSS */}
      <img src={image} alt={alt ?? `${f.name} portrait`} loading="lazy" />
      {status && (
        <span className={`pf-avatar-state pf-avatar-state-${status.kind}`} role="img" aria-label={status.label}>
          <Icon name={status.kind === "success" ? "check" : status.kind === "danger" ? "close" : "clock"} />
        </span>
      )}
    </span>
  );
}

/** Farmhand passport: the character's identity, kept separate from its strategy template and version. */
export function Passport({
  farmhand,
  chain,
  status,
  compact = false,
  actions,
  portraitSrc,
}: {
  farmhand: FarmhandId;
  chain?: Pick<ChainConfig, "name" | "testnet">;
  status: { label: string; kind: StatusKind };
  compact?: boolean;
  actions?: ReactNode;
  portraitSrc?: string;
}) {
  const f = farmhands[farmhand];
  return (
    <article className={`pf-passport ${compact ? "pf-passport-compact" : ""}`}>
      <header className="pf-passport-top">
        <span>
          <Icon name="farmer" /> FARMHAND
        </span>
        <ChainLabel name={chain?.name ?? f.chain} testnet={chain?.testnet} />
      </header>
      <div className="pf-passport-main">
        <div className="pf-passport-portrait">
          {compact ? (
            <Avatar farmhand={farmhand} size="lg" src={portraitSrc} />
          ) : (
            // eslint-disable-next-line @next/next/no-img-element -- static art, sized by CSS
            <img src={portraitSrc ?? f.portrait.src} alt={`${f.name} Farmhand portrait`} loading="lazy" />
          )}
          <span className="pf-passport-photo-corner" aria-hidden="true" />
        </div>
        <div className="pf-passport-identity">
          <div className="pf-passport-name">
            <h3>{f.name}</h3>
            <Status {...status} />
          </div>
          <p>{f.template}</p>
          <span className="pf-version">
            TEMPLATE <strong>v{f.version}</strong>
          </span>
        </div>
      </div>
      {actions && <div className="pf-passport-actions">{actions}</div>}
      <footer className="pf-passport-footer">
        <Icon name="permit" /> Artwork changes the face. Grants define the work.
      </footer>
    </article>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Meters
// ---------------------------------------------------------------------------------------------------------------------

function exact(raw: bigint, decimals: number | undefined): string {
  return decimals === undefined ? raw.toString() : formatUnits(raw, decimals);
}

/** Spend against budget with exact amounts. The fill is clamped; an over-limit value stays explicit in the text. */
export function BudgetMeter({
  used,
  limit,
  decimals,
  symbol,
  label = "Cumulative input-token spend",
}: {
  used: bigint;
  limit: bigint;
  decimals: number | undefined;
  symbol: string;
  label?: string;
}) {
  const over = used > limit;
  const pct = limit > 0n ? Math.min(100, Number((used * 10_000n) / limit) / 100) : 0;
  const remaining = limit > used ? limit - used : 0n;
  return (
    <div className={`pf-budget ${over ? "pf-budget-over" : ""}`}>
      <div className="pf-budget-heading">
        <span>{label}</span>
        <strong>
          {exact(used, decimals)}{" "}
          <span>
            / {exact(limit, decimals)} {symbol}
          </span>
        </strong>
      </div>
      <div
        className="pf-budget-track farm-crop-track"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-valuetext={`${exact(used, decimals)} of ${exact(limit, decimals)} ${symbol} spent${over ? ", over limit" : ""}`}
      >
        <span style={{ ["--pf-budget" as string]: `${pct.toFixed(2)}%` }} />
      </div>
      <div className="pf-budget-caption">
        <span>{over ? "Over the configured cap" : `${exact(remaining, decimals)} ${symbol} remaining`}</span>
        <span>Input-token spend</span>
      </div>
    </div>
  );
}

/** Rate-limit meter from executionsRemaining(grantId): executions used in the open window, and when it resets. */
export function ExecutionsMeter({
  remaining,
  max,
  windowSeconds,
  windowResetsAt,
  nowSeconds,
  inactive,
  fullReset = false,
}: {
  remaining: bigint;
  max: number;
  windowSeconds: number;
  windowResetsAt: bigint;
  nowSeconds: bigint;
  /** Revoked or expired grants cannot execute whatever the window says. */
  inactive?: string;
  fullReset?: boolean;
}) {
  const used = BigInt(max) > remaining ? BigInt(max) - remaining : 0n;
  const pct = max > 0 ? Math.min(100, (Number(used) / max) * 100) : 0;
  const open = windowResetsAt > 0n;
  const elapsed = inactive ? undefined : windowProgress(nowSeconds, windowResetsAt, windowSeconds);
  const resetAt = fullReset ? formatUtc(windowResetsAt).replace("T", " ").replace(/Z$/, " UTC") : formatUtcShort(windowResetsAt);
  const reset = open
    ? `Window resets ${resetAt} · ${relative(windowResetsAt, nowSeconds)}`
    : "No window open: the next execution starts one";
  return (
    <div className={`pf-budget ff-exec ${remaining === 0n && open ? "pf-budget-over" : ""}`}>
      <PoliteStatus>{!inactive && remaining === 0n && open ? `Rate limit reached. ${reset}.` : ""}</PoliteStatus>
      <div className="pf-budget-heading">
        <span>Executions this window</span>
        <strong>
          {remaining.toString()} <span>of {max} left</span>
        </strong>
      </div>
      <div
        className="pf-budget-track farm-exec-track"
        role="meter"
        aria-label="Executions used in the current rate-limit window"
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={Number(used)}
        aria-valuetext={`${remaining} of ${max} executions left`}
      >
        <span style={{ ["--pf-budget" as string]: `${pct.toFixed(2)}%` }} />
      </div>
      {elapsed !== undefined && (
        <div className="farm-window" aria-hidden="true">
          <Icon name="sun" />
          <span className="farm-window-path">
            <span style={{ left: `${elapsed}%` }} />
          </span>
          <Icon name="moon" />
        </div>
      )}
      <div className="pf-budget-caption">
        <span>{inactive ?? reset}</span>
        {inactive && fullReset && open && <span>{reset}</span>}
        <span>
          {max} per {durationLabel(windowSeconds)}
        </span>
      </div>
    </div>
  );
}

export function durationLabel(seconds: number): string {
  if (seconds % 86_400 === 0 && seconds >= 172_800) return `${seconds / 86_400} days`;
  if (seconds % 3_600 === 0) return seconds === 3_600 ? "hour" : `${seconds / 3_600} hours`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

export function formatUtcShort(unix: bigint): string {
  const d = new Date(Number(unix) * 1000);
  if (Number.isNaN(d.getTime())) return unix.toString();
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function relative(unix: bigint, now: bigint): string {
  const delta = Number(unix - now);
  const abs = Math.abs(delta);
  const text = abs >= 86_400 ? `${Math.round(abs / 86_400)}d` : abs >= 3_600 ? `${Math.round(abs / 3_600)}h` : `${Math.max(1, Math.round(abs / 60))}m`;
  return delta >= 0 ? `in ${text}` : `${text} ago`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Layout pieces
// ---------------------------------------------------------------------------------------------------------------------

export function PageHeading({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow: string;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-heading">
      <div>
        <p className="eyebrow">{eyebrow}</p>
        <h1>{title}</h1>
        {description && <p className="muted page-description">{description}</p>}
      </div>
      {actions && <div className="actions">{actions}</div>}
    </header>
  );
}

export function Stepper({ current, labels }: { current: number; labels: string[] }) {
  return (
    <ol className="flow-stepper">
      {labels.map((label, i) => (
        <li key={label} className={i === current ? "current" : i < current ? "done" : ""} aria-current={i === current ? "step" : undefined}>
          <span className="farm-step-icon" aria-hidden="true">
            {i === current && i < 2
              ? <SpotArt asset={i === 0 ? art.seedSatchel : art.permissionGate} />
              : <Icon name={i < current ? "check" : (["sprout", "gate", "permit"][i] ?? "permit")} />}
          </span>
          {label}
        </li>
      ))}
    </ol>
  );
}

export function Notice({ kind = "info", children, announce = true }: {
  kind?: "info" | "warning" | "danger" | "success"; children: ReactNode; announce?: boolean;
}) {
  return (
    <div className={`notice notice-${kind}`} role={kind === "danger" && announce ? "alert" : undefined}>
      <Icon name={kind === "danger" || kind === "warning" ? "alert" : "shield"} />
      <div>{children}</div>
    </div>
  );
}

/** Keep a live region mounted while the read or transaction state changes. */
export function PoliteStatus({ children }: { children: string }) {
  return <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{children}</span>;
}

export function fieldErrorProps(id: string, error?: string) {
  return error ? { "aria-invalid": true, "aria-describedby": id } as const : {};
}

export function FieldError({ id, message }: { id: string; message?: string }) {
  return message ? <small id={id} className="flow-inline-error">{message}</small> : null;
}

/** Backwards-compatible alias used by older call sites. */
export function Callout({ tone, children }: { tone: "info" | "warn" | "danger"; children: ReactNode }) {
  return <Notice kind={tone === "warn" ? "warning" : tone}>{children}</Notice>;
}

export function Kv({ rows }: { rows: [ReactNode, ReactNode][] }) {
  return (
    <dl className="kv">
      {rows.map(([k, v], i) => (
        <div key={i}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A quiet ledger for every transaction preview. Rows are rendered as text. */
export function Receipt({
  eyebrow = "Owner transaction",
  title,
  rows,
  footer,
  children,
}: {
  eyebrow?: string;
  title: string;
  rows: [string, ReactNode][];
  footer?: string;
  children?: ReactNode;
}) {
  return (
    <section className="pf-receipt">
      <header>
        <div>
          <p className="eyebrow">{eyebrow}</p>
          <h3>{title}</h3>
        </div>
        <span className="pf-receipt-stamp" aria-hidden="true">
          <Icon name="permit" />
          <span>
            REVIEW
            <br />
            REQUIRED
          </span>
        </span>
      </header>
      <dl>
        {rows.map(([label, value], i) => (
          <div key={`${label}-${i}`}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {children}
      {footer && <footer>{footer}</footer>}
    </section>
  );
}

export function Authority({
  title = "The farmer keeps the keys.",
  description = "Only the owner can withdraw, enable adapters, grant or revoke permissions.",
}: {
  title?: string;
  description?: string;
}) {
  return (
    <aside className="pf-authority">
      <span className="pf-authority-seal">
        <Icon name="shield" />
      </span>
      <div>
        <strong>{title}</strong>
        <p>{description}</p>
      </div>
    </aside>
  );
}

export function EmptyState({
  eyebrow = "Room to grow",
  title,
  description,
  art: scene = "field-rest",
  actions,
}: {
  eyebrow?: string;
  title: string;
  description: ReactNode;
  art?: "field-rest" | "permission-gate";
  actions?: ReactNode;
}) {
  return (
    <div className="ws-illustrated-empty">
      <section className="pf-empty">
        <SpotArt className="pf-empty-art" asset={scene === "permission-gate" ? art.permissionGate : art.fieldRest} />
        <div className="pf-empty-copy">
          <p className="eyebrow">{eyebrow}</p>
          <h2>{title}</h2>
          <p>{description}</p>
          {actions && <div className="actions">{actions}</div>}
        </div>
      </section>
    </div>
  );
}

export function Switch({
  label,
  description,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <label className="pf-switch-row" htmlFor={id}>
      <span>
        <strong>{label}</strong>
        {description && <small>{description}</small>}
      </span>
      <input className="pf-switch" type="checkbox" id={id} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

export function OwnerNote() {
  return (
    <div className="ws-owner-note">
      <Icon name="lock" />
      <div>
        <strong>Owner powers stay with you.</strong>
        <p>Withdraw funds, enable adapters, issue grants, and revoke access. The operator has no access to owner functions.</p>
      </div>
    </div>
  );
}

/** The selected-field plaque shown above owner flows. */
export function FieldPlaque({ name, config }: { name: string; config: ChainConfig }) {
  return (
    <div className="flow-context flow-field-plaque">
      <span className="flow-field-icon">
        <Icon name="leaf" />
      </span>
      <div>
        <span className="flow-context-label">THE SELECTED FIELD</span>
        <strong>{name}</strong>
      </div>
      <div className="flow-context-meta">
        <ChainLabel name={config.name} testnet={config.testnet} />
        <span>
          <Icon name="lock" /> Owner controls
        </span>
      </div>
    </div>
  );
}

export function TextLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link className="text-link" href={href}>
      {children}
    </Link>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Dialog and transaction status
// ---------------------------------------------------------------------------------------------------------------------

/** Accessible dialog: focus moves in on open, Tab stays inside, Escape closes, focus returns to the opener. */
export function Modal({ title, onClose, children, footer, closeDisabled = false, initialFocus, dialogKind }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  closeDisabled?: boolean;
  initialFocus?: RefObject<HTMLElement | null>;
  /** Registry kind for this dialog while open; lets auto-open logic ignore its own dialog. */
  dialogKind?: string;
}) {
  const ref = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const dismiss = useEffectEvent(() => onClose());
  useEffect(() => registerOpenDialog(dialogKind), [dialogKind]);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    (initialFocus?.current ?? ref.current)?.focus();
    document.body.classList.add("has-modal");
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (!closeButton.current?.disabled) dismiss();
      } else if (e.key === "Tab" && ref.current) {
        const focusable = Array.from(
          ref.current.querySelectorAll<HTMLElement>("a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),details > summary:first-child,[tabindex='0']"),
        ).filter((el) => el.tabIndex >= 0 && el.getClientRects().length > 0);
        const active = document.activeElement;
        const target = dialogTabTarget<Element | null>(focusable, active, ref.current, ref.current.contains(active), e.shiftKey);
        if (target instanceof HTMLElement) {
          e.preventDefault();
          target.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("has-modal");
      if (opener?.isConnected) opener.focus();
    };
  }, [initialFocus]);
  return (
    <div className="modal-backdrop" onClick={(e) => !closeDisabled && e.target === e.currentTarget && onClose()}>
      <section className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} ref={ref}>
        <header className="modal-header">
          <h2 id={titleId}>{title}</h2>
          <button ref={closeButton} type="button" className="icon-button" aria-label="Close dialog" onClick={onClose} disabled={closeDisabled}>
            <Icon name="close" />
          </button>
        </header>
        <div className="modal-body">{children}</div>
        {footer && <footer className="modal-footer">{footer}</footer>}
      </section>
    </div>
  );
}

export function TxStatus({ config, state, seal }: { config: ChainConfig; state: TxState; seal?: "granted" | "revoked" }) {
  const hash = "hash" in state ? state.hash : undefined;
  const link = hash ? explorerUrl(config, "tx", hash) : undefined;
  const kind = state.status === "confirmed" ? "success" : state.status === "failed" ? "danger" : "warning";
  const label = {
    idle: "",
    signing: "Waiting for your wallet signature…",
    pending: "Submitted. Waiting for confirmation…",
    confirmed: "Confirmed on-chain.",
    failed: `Did not complete: ${state.status === "failed" ? state.error : ""}`,
    unconfirmed: `Submitted, but the confirmation could not be read: ${
      state.status === "unconfirmed" ? state.error : ""
    }. Check the transaction in the explorer before doing anything again; it may still be mined.`,
  }[state.status];
  const phases = ["signing", "pending", "confirmed"];
  const phase = phases.indexOf(state.status);
  const confirmedSeal = state.status === "confirmed" && seal;
  const illustration = state.status === "pending" ? art.seedSatchel : undefined;
  return (
    <div>
      <PoliteStatus>{label}</PoliteStatus>
      {state.status !== "idle" && (
        <div key={state.status} className={`notice notice-${kind} ff-tx farm-tx`}>
          <div className={`farm-tx-mark ${kind === "success" ? "farm-stamp" : ""}`} aria-hidden="true">
            {illustration
              ? <SpotArt asset={illustration} />
              : <Icon name={confirmedSeal === "revoked" ? "gate" : kind === "success" ? "check" : kind === "danger" ? "alert" : state.status === "signing" ? "wallet" : "clock"} />}
          </div>
          <div className="farm-tx-copy">
            {phase >= 0 && (
              <ol className="farm-tx-phases" aria-label="Transaction progress">
                {["Sign", "Confirming", "Confirmed"].map((step, i) => (
                  <li key={step} aria-current={i === phase ? "step" : undefined} data-complete={i < phase}>{step}</li>
                ))}
              </ol>
            )}
            {confirmedSeal && <strong className="farm-tx-seal">{confirmedSeal === "granted" ? "Permissions granted" : "Permissions revoked"}</strong>}
            {label}{" "}
            {hash &&
              (link ? (
                <a className="mono" href={link} target="_blank" rel="noreferrer">
                  {shortAddress(hash)}
                </a>
              ) : (
                <span className="mono">{hash}</span>
              ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function IconLabel({ icon, children }: { icon: IconName; children: ReactNode }) {
  return (
    <>
      <Icon name={icon} /> {children}
    </>
  );
}

export { Meter, type MeterProps, type MeterTone } from "./ui/Meter";
export { MetricTile, MetricTileGrid, type MetricTileGridProps, type MetricTileProps } from "./ui/MetricTile";
export { PlanPath, type PlanPathProps, type PlanPathStep } from "./ui/PlanPath";
export { WalletPreview, type WalletBalanceChange, type WalletPreviewProps } from "./ui/WalletPreview";
