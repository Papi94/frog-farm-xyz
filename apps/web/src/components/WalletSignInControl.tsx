"use client";

import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import type { WalletSessionState } from "@/lib/auth/session";
import { shortAddress } from "@/lib/format";
import { useFarm } from "./FarmContext";
import { Icon } from "./icons";
import { AddressText, Kv, Modal, Notice, Status } from "./ui";
import { useWalletSessionContext } from "./WalletSessionContext";

/** Exact plain-language signing explanation shown before requesting a wallet message signature. */
export const SIGN_IN_PLAIN_COPY =
  "Sign this message to unlock your private agent details. It is not a transaction and moves no funds.";

function formatSessionExpiry(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export interface WalletSignInControlViewProps {
  config: ChainConfig;
  account?: Address;
  state: WalletSessionState;
  modalOpen: boolean;
  onOpenModal: () => void;
  onCloseModal: () => void;
  onSignIn: () => void;
  onSignOut: (everywhere?: boolean) => void;
}

/**
 * Pure presentational header control + dialog for Wallet Sign-In (PR #78).
 * - Hidden completely when sign-in is unavailable on this origin (such as pages.dev previews),
 *   when no wallet is connected, or during the initial capability check.
 * - Shows a compact "Sign in" button once a wallet is connected, or a "Signed in" pill when active.
 * - Dialog presents one-message signing copy, session state, "Sign out", and "Sign out everywhere".
 */
export function WalletSignInControlView({
  config,
  account,
  state,
  modalOpen,
  onOpenModal,
  onCloseModal,
  onSignIn,
  onSignOut,
}: WalletSignInControlViewProps) {
  // Never show anything scary on preview origins or while disconnected/checking.
  if (
    !account ||
    state.status === "unavailable" ||
    state.status === "disconnected" ||
    state.status === "checking"
  ) {
    return null;
  }

  const isSignedIn = state.status === "signed-in";
  const isPending = state.status === "signing-in";
  const isOtherAccount = state.status === "other-account";

  const triggerLabel = isSignedIn
    ? "Signed in"
    : isPending
      ? "Signing in…"
      : isOtherAccount
        ? "Switch sign-in"
        : "Sign in";

  return (
    <>
      <button
        type="button"
        className={`game-btn game-btn-hud ff-signin-hud-btn ${isSignedIn ? "game-btn-parchment is-signed-in" : "game-btn-wood"}`}
        onClick={onOpenModal}
        aria-haspopup="dialog"
        title={
          isSignedIn
            ? `Signed in on ${config.name} as ${shortAddress(state.address)}`
            : "Sign a message to unlock your private agent details"
        }
      >
        {isSignedIn ? (
          <span className="ff-signin-dot" aria-hidden="true" />
        ) : (
          <Icon name="lock" />
        )}
        <span>{triggerLabel}</span>
      </button>

      {modalOpen && (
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
                  <span>{isPending ? "Check your wallet…" : "Sign in"}</span>
                </button>
              </div>
            )
          }
        >
          {isSignedIn ? (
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

              {isOtherAccount && (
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
      )}
    </>
  );
}

/** Connected header control wired to FarmContext and WalletSessionContext. */
export function WalletSignInControl() {
  const { config, account } = useFarm();
  const { state, signIn, signOut, modalOpen, openModal, closeModal } = useWalletSessionContext();

  return (
    <WalletSignInControlView
      config={config}
      account={account}
      state={state}
      modalOpen={modalOpen}
      onOpenModal={openModal}
      onCloseModal={closeModal}
      onSignIn={() => {
        void signIn().then(() => closeModal()).catch(() => {});
      }}
      onSignOut={(everywhere = false) => {
        void signOut(everywhere).then(() => closeModal()).catch(() => {});
      }}
    />
  );
}
