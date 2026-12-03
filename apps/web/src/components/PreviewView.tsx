"use client";

import { useState } from "react";
import { previewToText, type SetupPreview } from "@/lib/preview";

/** Renders every call and field of the setup batch, with raw calldata, before the owner signs. */
export function PreviewView({ preview }: { preview: SetupPreview }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(previewToText(preview));
    setCopied(true);
  };

  return (
    <div className="preview">
      <div className="row">
        <strong>
          {preview.signature} on {preview.chainName} (chain {preview.chainId})
        </strong>
        <button type="button" className="secondary" onClick={copy}>
          {copied ? "Copied" : "Copy as text"}
        </button>
      </div>
      <p className="small">
        to <span className="mono">{preview.target}</span>, selector <span className="mono">{preview.selector}</span>,{" "}
        {preview.calls.length} calls, value 0
      </p>
      {preview.warnings.map((w) => (
        <p key={w} className="callout callout-danger">
          {w}
        </p>
      ))}
      {preview.calls.map((call) => (
        <div key={call.index} className="preview-call">
          <h3>
            Call {call.index + 1} of {preview.calls.length}: <span className="mono">{call.signature}</span>{" "}
            <span className="mono muted">[{call.selector}]</span>
          </h3>
          {call.items.map((item) => (
            <div key={item.title} className="preview-item">
              <h4 className="mono">{item.title}</h4>
              <dl className="kv">
                {item.fields.map((f) => (
                  <div key={f.label} className={f.warning ? "kv-row warn" : "kv-row"}>
                    <dt className="mono">{f.label}</dt>
                    <dd className="mono break">
                      {f.value}
                      {f.warning && <span className="field-warning">{f.warning}</span>}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
          <details>
            <summary>Raw calldata ({(call.data.length - 2) / 2} bytes)</summary>
            <pre className="raw">{call.data}</pre>
          </details>
        </div>
      ))}
      <details>
        <summary>Raw multicall calldata ({(preview.data.length - 2) / 2} bytes)</summary>
        <pre className="raw">{preview.data}</pre>
      </details>
    </div>
  );
}
