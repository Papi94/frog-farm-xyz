"use client";

import { useState } from "react";
import { art } from "@/art/manifest";
import { previewToText, type SetupPreview } from "@/lib/preview";
import { Icon } from "./icons";
import { SpotArt } from "./SpotArt";

/** Renders every call and field of the setup batch, with raw calldata, before the owner signs. */
export function PreviewView({ preview, showWarnings = true }: { preview: SetupPreview; showWarnings?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(previewToText(preview));
    setCopied(true);
  };

  return (
    <div className="ff-preview">
      <div className="ff-preview-head">
        <SpotArt asset={art.permissionGate} className="farm-preview-art" />
        <div>
          <p className="eyebrow">Exact preview</p>
          <strong className="mono break">
            {preview.signature} [{preview.selector}]
          </strong>
          <p className="small muted">
            to <span className="mono break">{preview.target}</span> on {preview.chainName} (chain {preview.chainId}), {preview.calls.length} calls, value 0
          </p>
        </div>
        <button type="button" className="btn btn-secondary btn-small" onClick={copy}>
          <Icon name="copy" /> {copied ? "Copied" : "Copy as text"}
        </button>
      </div>
      {showWarnings && preview.warnings.map((w) => (
        <div key={w} className="notice notice-danger">
          <Icon name="alert" />
          <div>{w}</div>
        </div>
      ))}
      {preview.calls.map((call) => (
        <section key={call.index} className="ff-preview-call">
          <h3>
            Call {call.index + 1} of {preview.calls.length}: <span className="mono break">{call.signature}</span>{" "}
            <span className="mono muted">[{call.selector}]</span>
          </h3>
          {call.items.map((item) => (
            <div key={item.title} className="ff-preview-item">
              <h4 className="mono">{item.title}</h4>
              <dl className="kv">
                {item.fields.map((f) => (
                  <div key={f.label} className={f.warning ? "ff-warn" : undefined}>
                    <dt className="mono">{f.label}</dt>
                    <dd className="mono break">
                      {f.value}
                      {f.warning && <span className="ff-field-warning">{f.warning}</span>}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
          <details className="flow-envelope">
            <summary>Raw calldata ({(call.data.length - 2) / 2} bytes)</summary>
            <pre className="ff-raw" tabIndex={0} role="region" aria-label={`Raw calldata for call ${call.index + 1}`}>{call.data}</pre>
          </details>
        </section>
      ))}
      <details className="flow-envelope">
        <summary>Raw multicall calldata ({(preview.data.length - 2) / 2} bytes)</summary>
        <pre className="ff-raw" tabIndex={0} role="region" aria-label="Raw multicall bytes">{preview.data}</pre>
      </details>
    </div>
  );
}
