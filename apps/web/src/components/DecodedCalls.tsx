"use client";

import { useMemo } from "react";
import type { Address, Hex } from "viem";
import type { ChainConfig } from "@/config/chains";
import { decodeTransaction, transactionFacts, type CalldataContext, type DecodedArg, type DecodedCall } from "@/lib/decodeCalldata";
import { AddressText } from "./ui";

function ArgValue({ arg, config }: { arg: DecodedArg; config: ChainConfig }) {
  if (!arg.address) return <span className="mono">{arg.text}</span>;
  return (
    <span>
      {arg.label && <span>{arg.label} </span>}
      <AddressText config={config} address={arg.address} />
    </span>
  );
}

function CallItem({ call, config }: { call: DecodedCall; config: ChainConfig }) {
  return (
    <li className="ff-decoded-call" data-unknown={call.unknown || undefined}>
      <p className="ff-decoded-head">
        {call.functionName ? (
          <code title={call.signature}>{call.functionName}</code>
        ) : (
          <strong>{call.data === "0x" ? "Plain transfer" : "Unknown call"}</strong>
        )}
        <span className="muted"> on </span>
        {call.targetIsVault ? <strong>your vault </strong> : call.targetLabel ? <span>{call.targetLabel} </span> : null}
        <AddressText config={config} address={call.target} />
      </p>
      {call.args.length > 0 && (
        <dl className="kv ff-decoded-args">
          {call.args.map((arg, i) => (
            <div key={`${arg.name}-${i}`}>
              <dt>{arg.name}</dt>
              <dd>
                <ArgValue arg={arg} config={config} />
              </dd>
            </div>
          ))}
        </dl>
      )}
      {call.notes.map((note) => (
        <p key={note} className="small ff-decoded-note">{note}</p>
      ))}
      {call.trailing?.settingsHash && (
        <p className="small muted">
          Then {call.trailing.bytes} bytes of Farmhand settings, hash <span className="mono break">{call.trailing.settingsHash}</span>
        </p>
      )}
      {call.unknown && call.data !== "0x" && (
        <>
          <p className="small">
            Selector <code>{call.selector ?? "none"}</code> is not one this app can decode. Check the bytes and the target before you sign.
          </p>
          <pre className="ff-raw" tabIndex={0} role="region" aria-label="Bytes of the unknown call">{call.data}</pre>
        </>
      )}
      {call.inner && call.inner.length > 0 && (
        <ol className="ff-decoded-list">
          {call.inner.map((inner, i) => (
            <CallItem key={i} call={inner} config={config} />
          ))}
        </ol>
      )}
    </li>
  );
}

/**
 * Every call in a transaction, decoded from the exact bytes that will be signed, with the raw hex one click down.
 * Labels come from the decoded addresses. A selector the app cannot decode shows as an unknown call with its bytes.
 */
export function DecodedCalls({
  config,
  vault,
  tokens,
  to,
  value = 0n,
  data,
  showRaw = true,
}: {
  config: ChainConfig;
  vault?: Address;
  tokens?: CalldataContext["tokens"];
  to: Address;
  value?: bigint;
  data: Hex;
  showRaw?: boolean;
}) {
  const decoded = useMemo(() => decodeTransaction({ to, value, data }, { config, vault, tokens }), [config, vault, tokens, to, value, data]);
  return (
    <section className="ff-decoded" aria-label="Decoded calls" data-decoded-calls>
      <p className="eyebrow">Decoded from the bytes you sign</p>
      <ol className="ff-decoded-list">
        {decoded.calls.map((call, i) => (
          <CallItem key={i} call={call} config={config} />
        ))}
      </ol>
      <p className="small">{transactionFacts(decoded, config.nativeSymbol).join(" ")}</p>
      {showRaw && (
        <details className="flow-envelope">
          <summary>Raw calldata · {(data.length - 2) / 2} bytes</summary>
          <pre className="ff-raw" tabIndex={0} role="region" aria-label="Raw transaction bytes">{data}</pre>
        </details>
      )}
    </section>
  );
}
