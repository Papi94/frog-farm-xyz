"use client";

import { useCallback, useState } from "react";
import type { Address } from "viem";
import { useConfig } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultAbi } from "@/abi";
import { art } from "@/art/manifest";
import { adapterInfo } from "@/lib/adapters";
import type { GrantView, VaultState } from "@/lib/chainReads";
import { shortAddress } from "@/lib/format";
import { nextStepAfter } from "@/lib/journey";
import { permitRevocationCopy } from "@/lib/policy";
import { symbolOf } from "@/lib/tokens";
import { decodeRevokeCall, encodeRevoke, encodeSetAdapter } from "@/lib/vaultCalls";
import { OwnerTxDialog } from "./OwnerTxDialog";
import { FlowDoneScene } from "./SignedFlowState";
import { Notice } from "./ui";
import type { VaultScope } from "./VaultGate";

/** setAdapter(adapter, enabled) through the owner review dialog. */
export function useAdapterToggle(scope: VaultScope) {
  const wagmiConfig = useConfig();
  const [pending, setPending] = useState<{ adapter: Address; enabled: boolean } | null>(null);
  const label = pending ? adapterInfo(scope.config, pending.adapter)?.label ?? `adapter ${shortAddress(pending.adapter)}` : "";
  const dialog = pending && scope.vault && (
    <OwnerTxDialog
      title={`${pending.enabled ? "Enable" : "Disable"} ${label}`}
      receiptTitle={`${pending.enabled ? "Enable" : "Disable"} ${label}`}
      rows={[
        ["Vault", <span key="v" className="mono break">{scope.vault}</span>],
        ["Function", "setAdapter(address,bool)"],
        ["Adapter", <span key="a" className="mono break">{pending.adapter}</span>],
        ["Change", pending.enabled ? "Disabled → enabled" : "Enabled → disabled"],
        ["Effect", pending.enabled ? "Grants for this adapter can execute again" : "Every grant using this adapter stops executing"],
        ["Grants changed", "None"],
      ]}
      config={scope.config}
      account={scope.account}
      vault={scope.vault}
      to={scope.vault}
      data={encodeSetAdapter(pending.adapter, pending.enabled)}
      canSign={scope.ownerActions}
      send={() =>
        writeContract(wagmiConfig, {
          chainId: scope.config.id,
          address: scope.vault!,
          abi: frogVaultAbi,
          functionName: "setAdapter",
          args: [pending.adapter, pending.enabled],
        })
      }
      onClose={() => setPending(null)}
    />
  );
  return { dialog, open: (adapter: Address, enabled: boolean) => setPending({ adapter, enabled }) };
}


/** revoke(grantIds) through the owner review dialog. */
export function useRevoke(
  scope: VaultScope,
  state: VaultState | undefined,
  options?: {
    pause?: boolean;
    initial?: GrantView;
    restoreFocus?: () => void;
    /** Optional Farmhand name when revoking all grants for a hosted Farmhand (e.g. "Weathervane"). */
    farmhandLabel?: string;
    onConfirmed?: () => void;
  },
) {
  const wagmiConfig = useConfig();
  const [grants, setGrants] = useState<GrantView[] | null>(() => options?.initial ? [options.initial] : null);
  const restoreFocus = options?.restoreFocus;
  const close = useCallback(() => {
    setGrants(null);
    if (restoreFocus) requestAnimationFrame(restoreFocus);
  }, [restoreFocus]);
  const ids = grants?.map((g) => g.id) ?? [];
  const label = options?.farmhandLabel;
  const revokeData = grants ? encodeRevoke(ids) : undefined;
  const decodedRevoke = revokeData ? decodeRevokeCall(revokeData, ids) : undefined;
  const revokeMatches = Boolean(decodedRevoke?.matchesReview);
  const dialog = grants && revokeData && scope.vault && (
    <OwnerTxDialog
      title={label ? `Stop ${label}` : options?.pause ? permitRevocationCopy.title : "Revoke permissions"}
      seal="revoked"
      receiptTitle={label ? `Stop ${label} · revoke ${ids.length === 1 ? `grant #${ids[0]}` : `${ids.length} grants`}` : `Revoke ${ids.length === 1 ? `grant #${ids[0]}` : `${ids.length} grants`}`}
      rows={[
        ["Vault", <span key="v" className="mono break">{scope.vault}</span>],
        ["Function", "revoke(uint256[])"],
        ...(label ? ([["Farmhand", label]] as [string, string][]) : []),
        [
          "Grant ids",
          decodedRevoke
            ? decodedRevoke.grantIds.map((i) => `#${i}`).join(", ")
            : "Could not decode calldata.",
        ],
        [
          "Grants covered",
          grants
            .map((g) => `#${g.id} ${symbolOf(state, g.tokenIn, scope.config)} → ${symbolOf(state, g.tokenOut, scope.config)}, operator ${shortAddress(g.operator)}`)
            .join("; "),
        ],
        [
          "Calldata check",
          revokeMatches
            ? `Revokes exactly ${decodedRevoke!.grantIds.map((i) => `#${i}`).join(", ")} on this vault.`
            : "Mismatch: do not sign. Close and review again.",
        ],
        ["Effect", "Permanently revokes these permissions on-chain; every later trade reverts with GrantRevokedError"],
        ["Funds transferred", "None"],
      ]}
      config={scope.config}
      account={scope.account}
      vault={scope.vault}
      tokens={state?.tokens}
      to={scope.vault}
      data={revokeData}
      canSign={scope.ownerActions}
      signReady={revokeMatches}
      keepOpenWhileBusy={Boolean(options?.pause || label)}
      artwork={art.permissionGate}
      send={() => {
        if (!decodedRevoke?.matchesReview) {
          throw new Error("Revoke calldata does not match the reviewed grant IDs.");
        }
        return writeContract(wagmiConfig, {
          chainId: scope.config.id,
          address: scope.vault!,
          abi: frogVaultAbi,
          functionName: "revoke",
          args: [decodedRevoke.grantIds],
        });
      }}
      onClose={close}
      onCheckAgain={() => void scope.state.refetch()}
      unconfirmedFallback={nextStepAfter("revoke", scope.vault).primary}
      onSubmitted={(outcome) => {
        if (outcome.kind === "confirmed") {
          void scope.state.refetch();
          options?.onConfirmed?.();
        }
      }}
      renderConfirmed={(outcome) => {
        const links = nextStepAfter("revoke", scope.vault!);
        return (
          <FlowDoneScene
            config={scope.config}
            hash={outcome.hash}
            eyebrow="Revocation confirmed"
            title={label ? `${label} stopped` : ids.length === 1 ? `Grant #${ids[0]} revoked` : `${ids.length} permissions revoked`}
            artwork={art.permissionGate}
            summary={
              <p>
                {label ? (
                  <>
                    Stopped <strong>{label}</strong> by permanently revoking <strong>{ids.map((i) => `#${i}`).join(", ")}</strong> on vault{" "}
                    <strong>{shortAddress(scope.vault!)}</strong>. No further trades can run under {ids.length === 1 ? "it" : "them"}.
                  </>
                ) : (
                  <>
                    Permanently revoked <strong>{ids.map((i) => `#${i}`).join(", ")}</strong> on vault{" "}
                    <strong>{shortAddress(scope.vault!)}</strong>. No further trades can run under {ids.length === 1 ? "it" : "them"}.
                  </>
                )}
              </p>
            }
            details={<p className="small muted">Your funds stay in your vault, and you can hire again later with fresh permissions.</p>}
            primary={links.primary}
            secondary={links.secondary}
            onNavigate={close}
          />
        );
      }}
    >
      {(options?.pause || label) && (
        <Notice kind="warning">
          <strong>This cannot be undone.</strong> {permitRevocationCopy.confirmation} Your tokens stay in your vault, and you can hire again later with new permissions.
        </Notice>
      )}
      <Notice kind="warning">Revocation does not undo swaps that already executed. Pending actions are blocked once it confirms.</Notice>
    </OwnerTxDialog>
  );
  return { dialog, open: setGrants };
}

