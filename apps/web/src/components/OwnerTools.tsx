"use client";

import { useState } from "react";
import { decodeFunctionResult, formatEther, getAddress, isAddress, type Address, type Hex } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import type { VaultState } from "@/lib/chainReads";
import { formatTokenAmount, parseAmount } from "@/lib/format";
import { useTx } from "@/lib/hooks";
import {
  analyzeOwnerCall,
  encodeOwnerExecute,
  parseOwnerCalls,
  totalValue,
  type OwnerCallRow,
} from "@/lib/ownerCall";
import { describeRevert } from "@/lib/revert";
import { wasSubmitted } from "@/lib/tx";
import { AgentProposals } from "./AgentProposals";
import { Callout, Section, TxStatus } from "./ui";

interface Props {
  config: ChainConfig;
  state: VaultState;
  account: Address;
  isOwner: boolean;
}

export function OwnerTools(props: Props) {
  return (
    <>
      <Withdraw {...props} />
      <Section title="Advanced">
        <details className="advanced">
          <summary>Owner call (ownerExecute)</summary>
          <OwnerCallPanel {...props} />
        </details>
      </Section>
      <AgentProposals />
    </>
  );
}

function Withdraw({ config, state, account, isOwner }: Props) {
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: config.id });
  const tx = useTx();
  const withBalance = state.tokens.filter((t) => t.decimals !== undefined);
  const [token, setToken] = useState<string>(withBalance[0]?.address ?? "");
  const [to, setTo] = useState<string>(account);
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string>();

  const selected = withBalance.find((t) => t.address === token);
  const raw = selected?.decimals !== undefined ? parseAmount(amount, selected.decimals) : undefined;
  const toValid = isAddress(to.trim(), { strict: false });
  const valid = !!selected && raw !== undefined && raw > 0n && toValid;
  const tooMuch = selected?.balance !== undefined && raw !== undefined && raw > selected.balance;

  const submit = async () => {
    if (!valid || !selected || raw === undefined || !client) return;
    setError(undefined);
    const recipient = getAddress(to.trim());
    try {
      await client.simulateContract({
        account,
        address: state.address,
        abi: frogVaultAbi,
        functionName: "withdraw",
        args: [selected.address, recipient, raw],
      });
    } catch (e) {
      setError(`Simulation reverted: ${describeRevert(e)}`);
      return;
    }
    await tx.run(config.id, () =>
      writeContract(wagmiConfig, {
        chainId: config.id,
        address: state.address,
        abi: frogVaultAbi,
        functionName: "withdraw",
        args: [selected.address, recipient, raw],
      }),
    );
  };

  return (
    <Section title="Withdraw">
      <p className="small muted">
        <code>withdraw(token, to, amount)</code> moves tokens out of the vault. Owner only.
      </p>
      <div className="grid3">
        <label className="field">
          Token
          <select value={token} onChange={(e) => setToken(e.target.value)}>
            {withBalance.map((t) => (
              <option key={t.address} value={t.address}>
                {t.symbol} ({t.balance !== undefined && t.decimals !== undefined ? formatTokenAmount(t.balance, t.decimals) : "?"})
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Amount
          <span className="row">
            <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" />
            <button
              type="button"
              className="secondary"
              onClick={() =>
                selected?.balance !== undefined &&
                selected.decimals !== undefined &&
                setAmount(formatTokenAmount(selected.balance, selected.decimals))
              }
            >
              Max
            </button>
          </span>
        </label>
        <label className="field">
          Recipient
          <input value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
      </div>
      {toValid && to.trim().toLowerCase() !== account.toLowerCase() && (
        <Callout tone="warn">The recipient is not your connected wallet. Double-check the address.</Callout>
      )}
      {tooMuch && <Callout tone="warn">Amount is above the vault balance.</Callout>}
      {amount && raw === undefined && <Callout tone="warn">Enter a plain decimal amount.</Callout>}
      {error && <Callout tone="danger">{error}</Callout>}
      <button type="button" onClick={submit} disabled={!isOwner || !valid || tx.busy}>
        Withdraw
      </button>
      <TxStatus config={config} state={tx.state} />
    </Section>
  );
}

type Simulation = { key: string; ok: true; results: readonly Hex[] } | { key: string; ok: false; error: string };

function OwnerCallPanel({ config, state, account, isOwner }: Props) {
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: config.id });
  const tx = useTx();
  const [rows, setRows] = useState<OwnerCallRow[]>([{ target: "", value: "0", data: "0x" }]);
  const [simulation, setSimulation] = useState<Simulation>();
  const [simulating, setSimulating] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);

  const parsed = parseOwnerCalls(rows);
  const calldata = parsed.errors.length === 0 ? encodeOwnerExecute(parsed.calls) : undefined;
  const value = totalValue(parsed.calls);
  const key = `${calldata ?? ""}:${value}`;
  const sim = simulation?.key === key ? simulation : undefined;

  const setRow = (i: number, patch: Partial<OwnerCallRow>) => {
    setRows((prev) => prev.map((r, j) => (j === i ? { ...r, ...patch } : r)));
    setAcknowledged(false);
  };

  const simulate = async () => {
    if (!calldata || !client) return;
    setSimulating(true);
    setAcknowledged(false);
    try {
      const result = await client.call({ account, to: state.address, data: calldata, value });
      const results = result.data
        ? decodeFunctionResult({ abi: frogVaultAbi, functionName: "ownerExecute", data: result.data })
        : [];
      setSimulation({ key, ok: true, results });
    } catch (e) {
      setSimulation({ key, ok: false, error: describeRevert(e) });
    } finally {
      setSimulating(false);
    }
  };

  const sign = async () => {
    if (!sim?.ok || !calldata) return;
    const calls = parsed.calls;
    const outcome = await tx.run(config.id, () =>
      writeContract(wagmiConfig, {
        chainId: config.id,
        address: state.address,
        abi: frogVaultAbi,
        functionName: "ownerExecute",
        args: [calls],
        value,
      }),
    );
    if (wasSubmitted(outcome)) {
      // Submitted calls, even unconfirmed ones, need a fresh simulation and acknowledgement before they can be signed
      // again, so one click cannot repeat a transfer.
      setSimulation(undefined);
      setAcknowledged(false);
    }
  };

  return (
    <div className="owner-call">
      <Callout tone="danger">
        <p>
          <strong>Arbitrary calls from the vault.</strong> <code>ownerExecute</code> can move every token and all native
          value the vault holds, grant approvals to anyone, and change any setting. It exists so funds are always
          recoverable. Only use calldata you built or verified yourself. Never paste calldata from an agent, a chat, or a
          website you do not control.
        </p>
      </Callout>
      {rows.map((row, i) => {
        const [call] = parseOwnerCalls([row]).calls;
        const analysis = call ? analyzeOwnerCall(call, state.address) : undefined;
        return (
          <fieldset key={i} className="token-row">
            <legend>Call {i + 1}</legend>
            <div className="grid3">
              <label className="field">
                Target
                <input value={row.target} onChange={(e) => setRow(i, { target: e.target.value })} placeholder="0x…" />
              </label>
              <label className="field">
                Value (wei)
                <input inputMode="numeric" value={row.value} onChange={(e) => setRow(i, { value: e.target.value })} />
              </label>
              <label className="field">
                Calldata (hex)
                <textarea value={row.data} onChange={(e) => setRow(i, { data: e.target.value })} rows={2} />
              </label>
            </div>
            {analysis && (
              <div className="small">
                <p>
                  Selector <span className="mono">{analysis.selector ?? "none"}</span>
                  {analysis.decoded && (
                    <>
                      {" "}
                      · decoded <span className="mono">{analysis.decoded}</span>
                    </>
                  )}
                </p>
                {analysis.warnings.map((w) => (
                  <p key={w} className="field-warning">
                    {w}
                  </p>
                ))}
              </div>
            )}
            {rows.length > 1 && (
              <button
                type="button"
                className="link"
                onClick={() => {
                  setRows((prev) => prev.filter((_, j) => j !== i));
                  setAcknowledged(false);
                }}
              >
                Remove call
              </button>
            )}
          </fieldset>
        );
      })}
      <button
        type="button"
        className="secondary"
        onClick={() => setRows((prev) => [...prev, { target: "", value: "0", data: "0x" }])}
      >
        Add call
      </button>

      {parsed.errors.length > 0 && (
        <Callout tone="warn">
          <ul>
            {parsed.errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </Callout>
      )}

      {calldata && (
        <>
          <p className="small">
            Transaction: to <span className="mono">{state.address}</span>, value{" "}
            <span className="mono">
              {value.toString()} wei ({formatEther(value)})
            </span>
          </p>
          <pre className="raw">{calldata}</pre>
          <button type="button" onClick={simulate} disabled={simulating || !client}>
            {simulating ? "Simulating…" : "Simulate (eth_call)"}
          </button>
        </>
      )}
      {sim && !sim.ok && <Callout tone="danger">Simulation reverted: {sim.error}</Callout>}
      {sim?.ok && (
        <Callout tone="info">
          Simulation succeeded. Return data:
          <ol>
            {sim.results.map((r, i) => (
              <li key={i} className="mono break">
                {r}
              </li>
            ))}
          </ol>
        </Callout>
      )}
      {sim?.ok && (
        <label className="check">
          <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />I verified
          every target, value, and the raw calldata above.
        </label>
      )}
      <button type="button" className="danger" onClick={sign} disabled={!isOwner || !sim?.ok || !acknowledged || tx.busy}>
        Sign owner call
      </button>
      <TxStatus config={config} state={tx.state} />
    </div>
  );
}
