"use client";

import { useCallback, useState, type FormEvent } from "react";
import type { VaultState } from "@/lib/chainReads";
import type { DepositPreview } from "@/lib/deposit";
import { errorMessage } from "@/lib/errors";
import { useDeposit } from "@/lib/useDeposit";
import { amountText } from "@/lib/tokens";
import { OwnerTxDialog } from "./OwnerTxDialog";
import { Notice } from "./ui";
import type { VaultScope } from "./VaultGate";

export function DepositAction({ scope, state }: { scope: VaultScope; state: VaultState }) {
  const { config, account, ownerActions } = scope;
  const { prepare, simulate, send } = useDeposit(config, state.address, account, ownerActions);
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState("");
  const [custom, setCustom] = useState("");
  const [amount, setAmount] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [preview, setPreview] = useState<DepositPreview>();
  const runSimulation = useCallback(() => preview ? simulate(preview) : Promise.reject(new Error("Review the deposit again.")), [preview, simulate]);

  if (!ownerActions) return null;

  const review = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (loading || !selection || !amount) return;
    setError(undefined);
    setLoading(true);
    try {
      setPreview(await prepare(selection === "native" ? { kind: "native" } :
        { kind: "erc20", address: selection === "custom" ? custom : selection }, amount));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className="ledger-form-body">
      {!open ? (
        <button className="btn btn-secondary" type="button" onClick={() => setOpen(true)}>Deposit</button>
      ) : (
        <form className="stack" onSubmit={review}>
          <label className="field">
            <span>Deposit asset</span>
            <select value={selection} onChange={(event) => setSelection(event.target.value)} disabled={loading}>
              <option value="">Choose an asset</option>
              {state.tokens.filter((token) => token.config.allowed).map((token) => (
                <option key={token.address} value={token.address}>{token.symbol}</option>
              ))}
              <option value="custom">Other whitelisted token</option>
              <option value="native">{config.nativeSymbol} · native</option>
            </select>
          </label>
          {selection === "custom" && (
            <label className="field">
              <span>Token contract</span>
              <input value={custom} onChange={(event) => setCustom(event.target.value)} disabled={loading} placeholder="0x…" required />
            </label>
          )}
          {selection === "native" && <p className="small muted">Native {config.nativeSymbol} can only be withdrawn through Advanced owner call.</p>}
          <label className="field">
            <span>Amount to deposit</span>
            <input value={amount} onChange={(event) => setAmount(event.target.value)} disabled={loading} inputMode="decimal" required />
          </label>
          {error && <Notice kind="danger">{error}</Notice>}
          <div className="actions">
            <button className="btn btn-primary" type="submit" disabled={loading || !selection || !amount}>{loading ? "Checking asset…" : "Review deposit"}</button>
            <button className="btn btn-secondary" type="button" disabled={loading} onClick={() => setOpen(false)}>Cancel</button>
          </div>
        </form>
      )}
      {preview && (
        <OwnerTxDialog
          title="Review deposit"
          receiptTitle="Deposit into your vault"
          rows={[
            ["Vault recipient", <span key="vault" className="mono break">{preview.vault}</span>],
            ["Asset", preview.asset.symbol],
            ["Amount", amountText(preview.amount, preview.asset)],
            [
              "Raw amount",
              preview.asset.kind === "native" ? `${preview.amount.toString()} wei` : preview.amount.toString(),
            ],
            ["Call", preview.asset.kind === "erc20" ? "transfer(vault, amount)" : "Native value transfer"],
          ]}
          config={config}
          account={preview.account}
          vault={preview.vault}
          tokens={preview.asset.kind === "erc20" ? [{ ...preview.asset }] : undefined}
          to={preview.to}
          data={preview.data}
          value={preview.value}
          canSign={ownerActions}
          simulate={runSimulation}
          send={() => send(preview)}
          onClose={() => setPreview(undefined)}
          onSubmitted={() => setAmount("")}
          keepOpenWhileBusy
        />
      )}
    </div>
  );
}
