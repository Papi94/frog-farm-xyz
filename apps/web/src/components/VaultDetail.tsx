"use client";

import type { Address } from "viem";
import { useConfig } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultAbi } from "@/abi";
import { findFeed, type ChainConfig } from "@/config/chains";
import type { GrantView, TokenView, VaultState } from "@/lib/chainReads";
import { formatBps, formatDuration, formatRelative, formatTokenAmount, formatUtc, shortAddress } from "@/lib/format";
import { errorMessage, useActivity, useTx } from "@/lib/hooks";
import { defaultFarmhandEligibility } from "@/lib/policy";
import { AddressText, Callout, Section, TxStatus, explorerUrl } from "./ui";

export function grantStatus(g: GrantView, nowSeconds: bigint): "active" | "revoked" | "expired" {
  if (g.revoked) return "revoked";
  if (g.expiry < nowSeconds) return "expired";
  return "active";
}

export function VaultDetail({ config, state, isOwner }: { config: ChainConfig; state: VaultState; isOwner: boolean }) {
  const wagmiConfig = useConfig();
  const tx = useTx();
  const activity = useActivity(config, state.address);
  const tokenOf = (a: Address) => state.tokens.find((t) => t.address.toLowerCase() === a.toLowerCase());
  const amount = (raw: bigint, token: Address) => {
    const t = tokenOf(token);
    return t?.decimals === undefined ? raw.toString() : formatTokenAmount(raw, t.decimals, t.symbol);
  };

  const revoke = (grantIds: bigint[]) =>
    tx.run(config.id, () =>
      writeContract(wagmiConfig, {
        chainId: config.id,
        address: state.address,
        abi: frogVaultAbi,
        functionName: "revoke",
        args: [grantIds],
      }),
    );
  const disableAdapter = (adapter: Address) =>
    tx.run(config.id, () =>
      writeContract(wagmiConfig, {
        chainId: config.id,
        address: state.address,
        abi: frogVaultAbi,
        functionName: "setAdapter",
        args: [adapter, false],
      }),
    );

  const activeIds = state.grants.filter((g) => grantStatus(g, state.nowSeconds) === "active").map((g) => g.id);
  const adapterLabel = (a: Address) => config.adapters.find((x) => x.address.toLowerCase() === a.toLowerCase())?.label;

  return (
    <>
      <TxStatus config={config} state={tx.state} />
      <Section title="Balances and token whitelist">
        <table>
          <thead>
            <tr>
              <th>Token</th>
              <th>Balance</th>
              <th>Whitelist</th>
              <th>Feed</th>
              <th>Spread</th>
              <th>Max age</th>
            </tr>
          </thead>
          <tbody>
            {state.tokens.map((t) => (
              <TokenRow key={t.address} config={config} token={t} />
            ))}
          </tbody>
        </table>
      </Section>

      <Section title="Adapters">
        {state.adapters.length === 0 && <p className="muted">No adapters configured or granted.</p>}
        <ul className="plain">
          {state.adapters.map((a) => (
            <li key={a.address} className="row">
              <AddressText config={config} address={a.address} full />
              <span className="muted">{adapterLabel(a.address) ?? "unlisted adapter"}</span>
              <span className={a.enabled ? "badge ok" : "badge"}>{a.enabled ? "enabled" : "disabled"}</span>
              {a.enabled && (
                <button
                  type="button"
                  className="danger"
                  disabled={!isOwner || tx.busy}
                  onClick={() => disableAdapter(a.address)}
                  title="setAdapter(adapter, false): every grant using this adapter stops executing"
                >
                  Disable adapter
                </button>
              )}
            </li>
          ))}
        </ul>
      </Section>

      <Section
        title="Grants"
        actions={
          activeIds.length > 1 ? (
            <button
              type="button"
              className="danger"
              disabled={!isOwner || tx.busy}
              onClick={() => revoke(activeIds)}
            >
              Revoke all active ({activeIds.length})
            </button>
          ) : undefined
        }
      >
        {state.grants.length === 0 && <p className="muted">No grants yet. Use the setup wizard to add a Farmhand.</p>}
        {state.omittedGrants > 0n && (
          <p className="muted small">Showing the newest grants; {state.omittedGrants.toString()} older grant(s) not loaded.</p>
        )}
        <div className="grant-list">
          {state.grants.map((g) => {
            const status = grantStatus(g, state.nowSeconds);
            const pct = g.totalBudget > 0n ? Number((g.spent * 10_000n) / g.totalBudget) / 100 : 0;
            const tIn = tokenOf(g.tokenIn);
            const tOut = tokenOf(g.tokenOut);
            const eligibility = defaultFarmhandEligibility([
              { label: tIn?.symbol ?? g.tokenIn, config: tIn?.config },
              { label: tOut?.symbol ?? g.tokenOut, config: tOut?.config },
            ]);
            return (
              <article key={g.id.toString()} className={`grant ${status}`}>
                <header className="row">
                  <strong>Grant #{g.id.toString()}</strong>
                  <span className={`badge ${status === "active" ? "ok" : ""}`}>{status}</span>
                  <span>
                    {tIn?.symbol ?? shortAddress(g.tokenIn)} → {tOut?.symbol ?? shortAddress(g.tokenOut)}
                  </span>
                  {status === "active" && (
                    <button
                      type="button"
                      className="danger"
                      disabled={!isOwner || tx.busy}
                      onClick={() => revoke([g.id])}
                    >
                      Revoke
                    </button>
                  )}
                </header>
                <dl className="kv">
                  <dt>Operator</dt>
                  <dd>
                    <AddressText config={config} address={g.operator} full />
                  </dd>
                  <dt>Adapter</dt>
                  <dd>
                    <AddressText config={config} address={g.adapter} /> {adapterLabel(g.adapter) ?? ""}
                  </dd>
                  <dt>Per-trade cap</dt>
                  <dd>{amount(g.maxAmountPerTrade, g.tokenIn)}</dd>
                  <dt>Spent / budget</dt>
                  <dd>
                    {amount(g.spent, g.tokenIn)} / {amount(g.totalBudget, g.tokenIn)} ({pct.toFixed(2)}%)
                    <progress max={100} value={Math.min(pct, 100)} />
                  </dd>
                  <dt>Expiry</dt>
                  <dd>
                    {formatUtc(g.expiry)} ({formatRelative(g.expiry, state.nowSeconds)})
                  </dd>
                  <dt>Default Farmhand</dt>
                  <dd>{eligibility.eligible ? "eligible" : `will refuse: ${eligibility.reasons.join(" ")}`}</dd>
                </dl>
              </article>
            );
          })}
        </div>
      </Section>

      <Section
        title="Activity"
        actions={
          <button type="button" className="secondary" onClick={() => activity.refetch()} disabled={activity.isFetching}>
            {activity.isFetching ? "Loading…" : "Refresh"}
          </button>
        }
      >
        {activity.error && <Callout tone="warn">Activity scan failed: {errorMessage(activity.error)}</Callout>}
        {activity.data && (
          <p className="muted small">
            Executed events in blocks {activity.data.fromBlock.toString()}–{activity.data.toBlock.toString()}.
          </p>
        )}
        {activity.data?.items.length === 0 && <p className="muted">No swaps in this range.</p>}
        {activity.data && activity.data.items.length > 0 && (
          <table>
            <thead>
              <tr>
                <th>Block</th>
                <th>Grant</th>
                <th>In</th>
                <th>Out</th>
                <th>Enforced min</th>
                <th>Route hash</th>
                <th>Tx</th>
              </tr>
            </thead>
            <tbody>
              {activity.data.items.map((a) => {
                const link = a.transactionHash ? explorerUrl(config, "tx", a.transactionHash) : undefined;
                return (
                  <tr key={`${a.transactionHash}-${a.grantId}-${a.amountIn}`}>
                    <td>{a.blockNumber?.toString() ?? "pending"}</td>
                    <td>#{a.grantId.toString()}</td>
                    <td>{amount(a.amountIn, a.tokenIn)}</td>
                    <td>{amount(a.amountOut, a.tokenOut)}</td>
                    <td>{amount(a.minAmountOut, a.tokenOut)}</td>
                    <td className="mono" title={a.routeHash}>
                      {shortAddress(a.routeHash)}
                    </td>
                    <td>
                      {link && a.transactionHash ? (
                        <a className="mono" href={link} target="_blank" rel="noreferrer">
                          {shortAddress(a.transactionHash)}
                        </a>
                      ) : (
                        "-"
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Section>
    </>
  );
}

function TokenRow({ config, token }: { config: ChainConfig; token: TokenView }) {
  const c = token.config;
  const feed = findFeed(config, c.feed);
  return (
    <tr>
      <td>
        <strong>{token.symbol}</strong> <AddressText config={config} address={token.address} />
      </td>
      <td>
        {token.balance === undefined || token.decimals === undefined
          ? "?"
          : formatTokenAmount(token.balance, token.decimals)}
      </td>
      <td>
        {!c.allowed ? (
          <span className="badge">not whitelisted</span>
        ) : c.oracleCheckDisabled ? (
          <span className="badge danger">allowed, oracle check DISABLED</span>
        ) : (
          <span className="badge ok">allowed, oracle checked</span>
        )}
      </td>
      <td>{c.allowed && !c.oracleCheckDisabled ? (feed?.description ?? shortAddress(c.feed)) : "-"}</td>
      <td>{c.allowed ? formatBps(c.maxSpreadBps) : "-"}</td>
      <td>{c.allowed ? formatDuration(c.maxStaleness) : "-"}</td>
    </tr>
  );
}
