"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { decodeFunctionResult, encodeFunctionData, formatEther, getAddress, isAddress, type Address, type Hex } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { writeContract } from "wagmi/actions";
import { erc20Abi, frogVaultAbi } from "@/abi";
import { art } from "@/art/manifest";
import { AgentProposals } from "@/components/AgentProposals";
import { vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { OwnerTxDialog } from "@/components/OwnerTxDialog";
import { FlowDoneScene } from "@/components/SignedFlowState";
import { SpotArt } from "@/components/SpotArt";
import { AddressText, Authority, ChainLabel, FieldError, fieldErrorProps, Notice, PoliteStatus, PageHeading, Receipt, TokenChip, TxStatus } from "@/components/ui";
import { OwnerActionNote, useVaultScope, VaultGate, type VaultScope } from "@/components/VaultGate";
import type { TokenView, VaultState } from "@/lib/chainReads";
import { formatTokenAmount, parseAmount, shortAddress } from "@/lib/format";
import { useTx } from "@/lib/hooks";
import { nextStepAfter } from "@/lib/journey";
import { analyzeOwnerCall, encodeOwnerExecute, parseOwnerCalls, totalValue, type OwnerCallRow } from "@/lib/ownerCall";
import { describeRevert } from "@/lib/revert";
import { amountText, groupedUnits } from "@/lib/tokens";
import { wasSubmitted } from "@/lib/tx";

export function WithdrawScreen() {
  const scope = useVaultScope();
  const showOwnerCall = useSearchParams().get("ownerCall") === "1";
  const advanced = useRef<HTMLDetailsElement>(null);
  const readyVault = scope.verified ? scope.state.data?.address : undefined;
  useEffect(() => {
    if (!showOwnerCall || !readyVault || !advanced.current) return;
    advanced.current.open = true;
    advanced.current.querySelector("summary")?.focus({ preventScroll: true });
    advanced.current.scrollIntoView({ block: "start" });
  }, [readyVault, showOwnerCall]);
  return (
    <>
      <PageHeading
        eyebrow="Vault · Withdraw"
        title="Withdraw funds"
        description="Move tokens out of your vault back to your wallet. Only the vault owner can withdraw."
      />
      <VaultGate scope={scope}>
        {(state) => (
          <>
            <div className="flow-context flow-field-plaque">
              <span className="flow-field-icon">
                <Icon name="barn" />
              </span>
              <div>
                <span className="flow-context-label">YOUR VAULT</span>
                <strong>{scope.name}</strong>
              </div>
              <div className="flow-context-meta">
                <ChainLabel name={scope.config.name} testnet={scope.config.testnet} />
                <span>
                  <Icon name="lock" /> Owner only
                </span>
              </div>
            </div>
            <OwnerActionNote scope={scope} />
            <Notice kind="warning">
              <strong>Withdrawing does not revoke permissions.</strong> Stop your Farmhand first if you want it to stop trading.{" "}
              <Link className="text-link" href={vaultHref("/revoke", scope.vault)}>
                Stop Farmhand
              </Link>
            </Notice>
            <div className="flow-two-columns">
              <Withdraw scope={scope} state={state} />
              <aside className="stack">
                <Authority title="Keep the final say." description="Your funds stay in your vault until you, the owner, choose to withdraw." />
                <section className="vault-ledger ledger-form flow-owner-tools">
                  <header className="vault-ledger-rail"><h2><Icon name="tools" /> More owner controls</h2></header>
                  <div className="flow-owner-links ledger-form-body">
                    <Link className="btn btn-secondary" href={vaultHref("/adapters", scope.vault)}>
                      <Icon name="tools" /> Manage swap adapters
                    </Link>
                    <Link className="btn btn-secondary" href={vaultHref("/revoke", scope.vault)}>
                      <Icon name="lock" /> Stop Farmhand permissions
                    </Link>
                    <Link className="btn btn-secondary" href={vaultHref("/permissions", scope.vault)}>
                      <Icon name="shield" /> View permissions
                    </Link>
                  </div>
                </section>
              </aside>
            </div>
            <section className="vault-ledger ff-advanced-card">
              <header className="vault-ledger-rail"><h2><Icon name="lock" /> Owner only</h2></header>
              <details className="ledger-form-body" id="owner-call" ref={advanced} open={showOwnerCall || undefined}>
                <summary>
                  <span className="flow-form-kicker">
                    <Icon name="alert" /> ADVANCED
                  </span>
                  <strong>Owner call · ownerExecute</strong>
                </summary>
                <OwnerCallPanel scope={scope} state={state} />
              </details>
            </section>
            <AgentProposals />
          </>
        )}
      </VaultGate>
    </>
  );
}

function Withdraw({ scope, state }: { scope: VaultScope; state: VaultState }) {
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: scope.config.id });
  const fieldId = useId();
  const tokens = state.tokens.filter((t) => t.decimals !== undefined);
  const [token, setToken] = useState<string>(tokens.find((t) => (t.balance ?? 0n) > 0n)?.address ?? tokens[0]?.address ?? "");
  const [to, setTo] = useState<string>(scope.account ?? "");
  const [amount, setAmount] = useState("");
  const [confirmedBalance, setConfirmedBalance] = useState<
    | { hash: Hex; status: "loading" }
    | { hash: Hex; status: "ready"; balance: bigint }
    | { hash: Hex; status: "unavailable" }
  >();
  const [review, setReview] = useState<{
    vault: Address;
    chainId: number;
    account?: Address;
    token: TokenView;
    amount: bigint;
    recipient: Address;
  }>();
  const closeReview = useCallback(() => {
    setReview(undefined);
    setConfirmedBalance(undefined);
  }, [setReview, setConfirmedBalance]);
  const currentReview = review?.vault === state.address && review.chainId === scope.config.id ? review : undefined;

  const selected = tokens.find((t) => t.address === token);
  const raw = selected?.decimals !== undefined ? parseAmount(amount, selected.decimals) : undefined;
  const toValid = isAddress(to.trim(), { strict: false });
  const recipient = toValid ? getAddress(to.trim()) : undefined;
  const tooMuch = selected?.balance !== undefined && raw !== undefined && raw > selected.balance;
  const amountError = tooMuch ? "The amount is above the vault balance."
    : amount && raw === undefined ? `Enter a plain decimal amount with at most ${selected?.decimals} decimals.`
    : amount && raw === 0n ? "Enter an amount greater than zero." : undefined;
  const recipientError = to.trim() && !toValid ? "Enter a valid recipient address." : undefined;
  const valid = Boolean(selected && raw !== undefined && raw > 0n && recipient && !tooMuch);

  return (
    <section className="card flow-form-sheet flow-withdraw-sheet ledger-sheet">
      <div className="flow-form-kicker">
        <Icon name="crate" /> OWNER WITHDRAWAL
      </div>
      <div className="card-head">
        <div className="game-inline-hero-title">
          <SpotArt asset={art.vaultBarnChest} className="game-inline-chest" />
          <h2>Withdraw to your wallet</h2>
        </div>
        <ChainLabel name={scope.config.name} testnet={scope.config.testnet} />
      </div>
      <div className="flow-balance-wallet">
        <div className="flow-wallet-pair">
          <span>AVAILABLE IN YOUR VAULT</span>
        </div>
        <div className="flow-balance-strip">
          {tokens
            .filter((t) => (t.balance ?? 0n) > 0n || tokens.length <= 2)
            .slice(0, 3)
            .map((t) => (
              <div key={t.address}>
                <span className="small muted">
                  <TokenChip symbol={t.symbol} size="sm" /> available
                </span>
                <strong>
                  {t.balance !== undefined ? groupedUnits(t.balance, t.decimals!) : "?"}
                  <small> {t.symbol}</small>
                </strong>
              </div>
            ))}
        </div>
      </div>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && selected && raw !== undefined && recipient) {
            // Keep the reviewed terms and starting balance available after the form resets or balances refresh.
            setReview({ vault: state.address, chainId: scope.config.id, account: scope.account, token: selected, amount: raw, recipient });
          }
        }}
      >
        <label className="field">
          <span>Asset to withdraw</span>
          <select value={token} onChange={(e) => setToken(e.target.value)}>
            {tokens.map((t) => (
              <option key={t.address} value={t.address}>
                {t.symbol} · {t.balance !== undefined ? groupedUnits(t.balance, t.decimals!) : "?"}
              </option>
            ))}
          </select>
        </label>
        <label className="field flow-amount-field">
          <span>Amount</span>
          <div className="flow-input-unit">
            <input {...fieldErrorProps(`${fieldId}-amount`, amountError)} inputMode="decimal" value={amount} placeholder="0.00" onChange={(e) => setAmount(e.target.value)} />
            <button
              type="button"
              onClick={() => selected?.balance !== undefined && selected.decimals !== undefined && setAmount(formatTokenAmount(selected.balance, selected.decimals))}
            >
              Use max
            </button>
          </div>
          <FieldError id={`${fieldId}-amount`} message={amountError} />
          <small className="muted">
            Available: {selected?.balance !== undefined && selected.decimals !== undefined ? amountText(selected.balance, selected) : "unknown"}
          </small>
        </label>
        <div className="flow-destination-group">
          <div className="flow-destination-heading">
            <Icon name="wallet" /> DESTINATION
          </div>
          <label className="field">
            <span>Recipient</span>
            <input {...fieldErrorProps(`${fieldId}-recipient`, recipientError)} className="mono" value={to} onChange={(e) => setTo(e.target.value)} placeholder="0x…" />
            <FieldError id={`${fieldId}-recipient`} message={recipientError} />
            <small className="muted">Defaults to your connected owner wallet.</small>
          </label>
        </div>
        {recipient && scope.account && recipient.toLowerCase() !== scope.account.toLowerCase() && (
          <Notice kind="warning">The recipient is not your connected wallet. Double-check the address.</Notice>
        )}
        <div className="flow-form-submit">
          <p>
            <Icon name="eye" /> Amount, recipient and balances are reviewed next.
          </p>
          <button type="submit" className="btn btn-primary" disabled={!valid}>
            Review withdrawal
          </button>
        </div>
      </form>
      {currentReview && (
        <OwnerTxDialog
          title="Review your withdrawal"
          receiptTitle={amountText(currentReview.amount, currentReview.token)}
          artwork={art.vaultBarnChest}
          rows={[
            ["From vault", <span key="v" className="mono break">{currentReview.vault}</span>],
            ["Action", "Withdraw tokens"],
            ["Token", <span key="t" className="mono break">{`${currentReview.token.symbol} · ${currentReview.token.address}`}</span>],
            ["Amount", `${currentReview.amount} raw = ${amountText(currentReview.amount, currentReview.token)}`],
            ["Destination", <span key="d" className="mono break">{currentReview.recipient}</span>],
            ["Balance before", currentReview.token.balance !== undefined ? amountText(currentReview.token.balance, currentReview.token) : "unknown"],
            ["Balance after", currentReview.token.balance !== undefined ? amountText(currentReview.token.balance - currentReview.amount, currentReview.token) : "unknown"],
            ["Grant changes", "None"],
          ]}
          config={scope.config}
          account={currentReview.account}
          vault={currentReview.vault}
          tokens={[currentReview.token]}
          to={currentReview.vault}
          data={encodeFunctionData({ abi: frogVaultAbi, functionName: "withdraw", args: [currentReview.token.address, currentReview.recipient, currentReview.amount] })}
          canSign={scope.ownerActions && currentReview.account === scope.account}
          keepOpenWhileBusy
          send={() =>
            writeContract(wagmiConfig, {
              chainId: scope.config.id,
              address: currentReview.vault,
              abi: frogVaultAbi,
              functionName: "withdraw",
              args: [currentReview.token.address, currentReview.recipient, currentReview.amount],
            })
          }
          onClose={closeReview}
          onCheckAgain={() => void scope.state.refetch()}
          unconfirmedFallback={nextStepAfter("withdraw", currentReview.vault).primary}
          onSubmitted={(outcome) => {
            setAmount("");
            if (outcome.kind === "confirmed") {
              setConfirmedBalance({ hash: outcome.hash, status: "loading" });
              const tokenAddr = currentReview.token.address;
              const vaultAddr = currentReview.vault;
              const receiptBlock = outcome.receipt.blockNumber;
              void (async () => {
                try {
                  let fresh: bigint | undefined;
                  if (client) {
                    try {
                      fresh = await client.readContract({
                        address: tokenAddr,
                        abi: erc20Abi,
                        functionName: "balanceOf",
                        args: [vaultAddr],
                        blockNumber: receiptBlock,
                      });
                    } catch {
                      const refreshed = await scope.state.refetch();
                      fresh = refreshed.data?.tokens.find((t) => t.address.toLowerCase() === tokenAddr.toLowerCase())?.balance;
                    }
                  } else {
                    const refreshed = await scope.state.refetch();
                    fresh = refreshed.data?.tokens.find((t) => t.address.toLowerCase() === tokenAddr.toLowerCase())?.balance;
                  }
                  if (fresh !== undefined) {
                    setConfirmedBalance({ hash: outcome.hash, status: "ready", balance: fresh });
                  } else {
                    setConfirmedBalance({ hash: outcome.hash, status: "unavailable" });
                  }
                } catch {
                  setConfirmedBalance({ hash: outcome.hash, status: "unavailable" });
                } finally {
                  void scope.state.refetch();
                }
              })();
            }
          }}
          renderConfirmed={(outcome) => {
            const links = nextStepAfter("withdraw", currentReview.vault);
            const balanceState = confirmedBalance?.hash === outcome.hash ? confirmedBalance : { hash: outcome.hash, status: "loading" as const };
            return (
              <FlowDoneScene
                config={scope.config}
                hash={outcome.hash}
                eyebrow="Withdrawal confirmed"
                title="Funds withdrawn!"
                artwork={art.vaultBarnChest}
                summary={
                  <p>
                    Sent <strong>{amountText(currentReview.amount, currentReview.token)}</strong> to{" "}
                    <strong>{shortAddress(currentReview.recipient)}</strong>.
                  </p>
                }
                details={
                  balanceState.status === "ready" ? (
                    <p className="small muted">Updated vault balance: {amountText(balanceState.balance, currentReview.token)}.</p>
                  ) : balanceState.status === "loading" ? (
                    <p className="small muted">Updated vault balance: updating…</p>
                  ) : undefined
                }
                primary={links.primary}
                secondary={links.secondary}
                onNavigate={closeReview}
                onAgain={{ label: "Withdraw more", onClick: closeReview }}
              />
            );
          }}
        />
      )}
    </section>
  );
}

type Simulation = { key: string; ok: true; results: readonly Hex[] } | { key: string; ok: false; error: string };

function OwnerCallPanel({ scope, state }: { scope: VaultScope; state: VaultState }) {
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: scope.config.id });
  const tx = useTx();
  const callId = useId();
  const simulationStatus = useRef<HTMLDivElement>(null);
  const transactionStatus = useRef<HTMLDivElement>(null);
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
    if (!calldata || !client || !scope.account) return;
    simulationStatus.current?.focus();
    setSimulating(true);
    setAcknowledged(false);
    try {
      const result = await client.call({ account: scope.account, to: state.address, data: calldata, value });
      const results = result.data ? decodeFunctionResult({ abi: frogVaultAbi, functionName: "ownerExecute", data: result.data }) : [];
      setSimulation({ key, ok: true, results });
    } catch (e) {
      setSimulation({ key, ok: false, error: describeRevert(e) });
    } finally {
      setSimulating(false);
    }
  };

  const sign = async () => {
    if (!sim?.ok || !calldata) return;
    transactionStatus.current?.focus();
    const calls = parsed.calls;
    const outcome = await tx.run(scope.config.id, () =>
      writeContract(wagmiConfig, { chainId: scope.config.id, address: state.address, abi: frogVaultAbi, functionName: "ownerExecute", args: [calls], value }),
    );
    if (wasSubmitted(outcome)) {
      // Submitted calls, even unconfirmed ones, need a fresh simulation and acknowledgement before they can be signed
      // again, so one click cannot repeat a transfer.
      setSimulation(undefined);
      setAcknowledged(false);
    }
  };

  return (
    <div className="stack ff-owner-call">
      <Notice kind="danger">
        <p>
          <strong>Arbitrary calls from the vault.</strong> <code>ownerExecute</code> can move every token and all native value the vault holds,
          grant approvals to anyone, and change any setting. It exists so funds are always recoverable. Only use calldata you built or verified
          yourself. Never paste calldata from an agent, a chat, or a website you do not control.
        </p>
      </Notice>
      {rows.map((row, i) => {
        const [call] = parseOwnerCalls([row]).calls;
        const analysis = call ? analyzeOwnerCall(call, state.address) : undefined;
        const errors = parsed.fieldErrors[i];
        const prefix = `${callId}-${i}`;
        return (
          <fieldset key={i} className="flow-param-group">
            <legend>
              <span>CALL {i + 1}</span>
            </legend>
            <div className="grid-3">
              <label className="field">
                <span>Target</span>
                <input {...fieldErrorProps(`${prefix}-target`, errors?.target)} aria-label="Target" value={row.target} placeholder="0x…" onChange={(e) => setRow(i, { target: e.target.value })} />
                <FieldError id={`${prefix}-target`} message={errors?.target} />
              </label>
              <label className="field">
                <span>Value in wei</span>
                <input {...fieldErrorProps(`${prefix}-value`, errors?.value)} aria-label="Value in wei" inputMode="numeric" value={row.value} onChange={(e) => setRow(i, { value: e.target.value })} />
                <FieldError id={`${prefix}-value`} message={errors?.value} />
              </label>
              <label className="field">
                <span>Calldata hex</span>
                <textarea {...fieldErrorProps(`${prefix}-data`, errors?.data)} aria-label="Calldata hex" rows={2} value={row.data} onChange={(e) => setRow(i, { data: e.target.value })} />
                <FieldError id={`${prefix}-data`} message={errors?.data} />
              </label>
            </div>
            {analysis && (
              <div className="small">
                <p>
                  Selector <span className="mono">{analysis.selector ?? "none"}</span>
                  {analysis.decoded && (
                    <>
                      {" "}
                      · decoded <span className="mono break">{analysis.decoded}</span>
                    </>
                  )}
                </p>
                {analysis.warnings.map((w) => (
                  <p key={w} className="ff-field-warning">
                    {w}
                  </p>
                ))}
              </div>
            )}
            {rows.length > 1 && (
              <button
                type="button"
                className="text-link"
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
      <div className="actions">
        <button type="button" className="btn btn-secondary" onClick={() => setRows((prev) => [...prev, { target: "", value: "0", data: "0x" }])}>
          Add call
        </button>
      </div>
      {parsed.errors.length > 0 && (
        <Notice kind="warning">
          <ul>
            {parsed.errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </Notice>
      )}
      {calldata && (
        <>
          <Receipt
            eyebrow="Owner call preview"
            title={`ownerExecute · ${parsed.calls.length} ${parsed.calls.length === 1 ? "call" : "calls"}`}
            rows={[
              ["To", <span key="to" className="mono break">{state.address}</span>],
              ["Value", `${value.toString()} wei · ${formatEther(value)} ${scope.config.nativeSymbol}`],
              ...parsed.calls.map((c, i): [string, React.ReactNode] => [
                `Call ${i + 1}`,
                <span key={i} className="mono break">{`${c.target} · ${c.value} wei · ${c.data}`}</span>,
              ]),
            ]}
          />
          <details className="flow-envelope" open>
            <summary>Raw ownerExecute calldata · {(calldata.length - 2) / 2} bytes</summary>
            <pre className="ff-raw" tabIndex={0} role="region" aria-label="Raw owner call bytes">{calldata}</pre>
          </details>
          <div className="actions">
            <button type="button" className="btn btn-secondary" onClick={simulate} disabled={simulating || !client || !scope.account}>
              {simulating ? "Simulating…" : "Simulate via eth_call"}
            </button>
          </div>
        </>
      )}
      <div ref={simulationStatus} tabIndex={-1} role="group" aria-label="Simulation result">
        <PoliteStatus>{simulating ? "Simulating the owner call." : sim?.ok ? "Simulation succeeded."
          : sim ? `Simulation reverted: ${sim.error}` : ""}</PoliteStatus>
      </div>
      {sim && !sim.ok && <Notice kind="danger" announce={false}>Simulation reverted: {sim.error}</Notice>}
      {sim?.ok && (
        <Notice kind="success">
          Simulation succeeded. Return data:
          <ol>
            {sim.results.map((r, i) => (
              <li key={i} className="mono break">
                {r}
              </li>
            ))}
          </ol>
        </Notice>
      )}
      {sim?.ok && (
        <label className="flow-check">
          <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
          <span>I verified every target, value, and the raw calldata above.</span>
        </label>
      )}
      <div className="actions">
        <button type="button" className="btn btn-danger" onClick={sign} disabled={!scope.ownerActions || !sim?.ok || !acknowledged || tx.busy}>
          Sign owner call
        </button>
      </div>
      <div ref={transactionStatus} tabIndex={-1} role="group" aria-label="Transaction status">
        <TxStatus config={scope.config} state={tx.state} />
      </div>
      {scope.vault && (
        <p className="small muted">
          Vault <AddressText config={scope.config} address={scope.vault} />
        </p>
      )}
    </div>
  );
}
