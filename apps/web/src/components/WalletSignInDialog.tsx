"use client";

import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import type { WalletSessionState } from "@/lib/auth/session";
import { shortAddress } from "@/lib/format";
import { Icon } from "./icons";
import { AddressText, Kv, Modal, Notice, Status } from "./ui";

/** Exact plain-language signing explanation shown before requesting a wallet message signature. */
export const SIGN_IN_PLAIN_COPY =
  "Sign this message to unlock your private agent details. It is not a transaction and moves no funds.";

export function formatSessionExpiry(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export interface WalletSignInDialogViewProps {
  config: ChainConfig;
  account?: Address;
  state: WalletSessionState;
  modalOpen: boolean;
  onCloseModal: () => void;
  onSignIn: () => void;
  onSignOut: (everywhere?: boolean) => void;
  onConnectWallet?: () => void;
}

/**
 * Pure presentational Wallet Sign-In dialog rendered outside the header's connected-account gate.
 * Handles disconnected wallets honestly with a Connect wallet action so withheld-detail CTAs are never a no-op.
 */
export function WalletSignInDialogView({
  config,
  account,
  state,
  modalOpen,
  onCloseModal,
  onSignIn,
  onSignOut,
  onConnectWallet,
}: WalletSignInDialogViewProps) {
  if (!modalOpen) return null;

  const isUnavailable = state.status === "unavailable";
  const isChecking = state.status === "checking";
  const isDisconnected = !account || state.status === "disconnected";
  const isSignedIn = Boolean(account) && state.status === "signed-in";
  const isPending = state.status === "signing-in";
  const isOtherAccount = Boolean(account) && state.status === "other-account";

  if (isUnavailable) {
    return (
      <Modal
        title="Private details sign-in"
        onClose={onCloseModal}
        footer={
          <div className="ff-signin-footer">
            <button
              type="button"
              className="game-btn game-btn-gold game-btn-sm"
              onClick={onCloseModal}
            >
              Close
            </button>
          </div>
        }
      >
        <div className="ff-signin-modal-body">
          <p className="muted">
            Sign-in is not available on this preview or network. Open frogfarm.xyz and sign in with your owner wallet to see private agent details.
          </p>
        </div>
      </Modal>
    );
  }

  if (isDisconnected) {
    return (
      <Modal
        title="Connect wallet to sign in"
        onClose={onCloseModal}
        footer={
          <div className="ff-signin-footer">
            <button
              type="button"
              className="game-btn game-btn-parchment game-btn-sm"
              onClick={onCloseModal}
            >
              Cancel
            </button>
            {onConnectWallet && (
              <button
                type="button"
                className="game-btn game-btn-gold game-btn-sm"
                onClick={onConnectWallet}
              >
                <Icon name="wallet" />
                <span>Connect wallet</span>
              </button>
            )}
          </div>
        }
      >
        <div className="ff-signin-modal-body">
          <p className="ff-signin-lead">
            Connect the vault owner wallet first, then sign one message to unlock your private agent details.
          </p>
          <p className="small muted">{SIGN_IN_PLAIN_COPY}</p>
          <Kv
            rows={[
              ["Network", `${config.name} · chain ${config.id}`],
              ["Cost", "Free · no gas, no on-chain transaction"],
            ]}
          />
        </div>
      </Modal>
    );
  }

  if (isChecking) {
    return (
      <Modal
        title="Sign in with your wallet"
        onClose={onCloseModal}
        footer={
          <div className="ff-signin-footer">
            <button
              type="button"
              className="game-btn game-btn-parchment game-btn-sm"
              onClick={onCloseModal}
            >
              Cancel
            </button>
          </div>
        }
      >
        <div className="ff-signin-modal-body">
          <p className="muted">Checking whether this browser is already signed in for private agent details…</p>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title={isSignedIn ? "Private details session" : "Sign in with your wallet"}
      onClose={onCloseModal}
      footer={
        isSignedIn ? (
          <div className="ff-signin-footer">
            <button
              type="button"
              className="game-btn game-btn-wood game-btn-sm"
              onClick={() => onSignOut(false)}
            >
              Sign out
            </button>
            <button
              type="button"
              className="game-btn game-btn-parchment game-btn-sm"
              onClick={() => onSignOut(true)}
            >
              Sign out everywhere
            </button>
            <button
              type="button"
              className="game-btn game-btn-gold game-btn-sm"
              onClick={onCloseModal}
            >
              Done
            </button>
          </div>
        ) : (
          <div className="ff-signin-footer">
            <button
              type="button"
              className="game-btn game-btn-parchment game-btn-sm"
              onClick={onCloseModal}
            >
              Cancel
            </button>
            <button
              type="button"
              className="game-btn game-btn-gold game-btn-sm"
              disabled={isPending}
              onClick={onSignIn}
            >
              <Icon name="permit" />
              <span>{isPending ? "Check your wallet…" : isOtherAccount ? "Switch sign-in" : "Sign in"}</span>
            </button>
          </div>
        )
      }
    >
      {isSignedIn && state.status === "signed-in" ? (
        <div className="ff-signin-modal-body">
          <p className="muted">
            Private agent reports and check details are unlocked for this owner wallet on {config.name}.
          </p>
          <Kv
            rows={[
              ["Session", <Status key="s" label="Signed in" kind="success" />],
              ["Owner wallet", <AddressText key="w" config={config} address={state.address} />],
              ["Network", `${config.name} · chain ${config.id}`],
              ["Expires", formatSessionExpiry(state.expiresAt)],
            ]}
          />
          <p className="small muted">
            Sign out ends this browser session. Sign out everywhere ends every active session for this wallet on {config.name}.
          </p>
        </div>
      ) : (
        <div className="ff-signin-modal-body">
          <p className="ff-signin-lead">{SIGN_IN_PLAIN_COPY}</p>

          {isOtherAccount && state.status === "other-account" && (
            <Notice kind="info">
              Currently signed in as <span className="mono">{shortAddress(state.address)}</span>. Sign in with{" "}
              <span className="mono">{shortAddress(account)}</span> to view details for the connected wallet.
            </Notice>
          )}

          {state.status === "error" && (
            <Notice kind="warning">{state.message}</Notice>
          )}

          <Kv
            rows={[
              ["Connected wallet", <AddressText key="w" config={config} address={account} />],
              ["Network", `${config.name} · chain ${config.id}`],
              ["Cost", "Free · no gas, no on-chain transaction"],
            ]}
          />
        </div>
      )}
    </Modal>
  );
}
