"use client";

import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import type { WalletSessionState } from "@/lib/auth/session";
import { shortAddress } from "@/lib/format";
import { useFarm } from "./FarmContext";
import { useVaultPresence } from "./NoVaultGuard";
import { Icon } from "./icons";
import { useWalletSessionContext } from "./WalletSessionContext";
import {
  SIGN_IN_PLAIN_COPY,
  WalletSignInDialogView,
  type WalletSignInDialogViewProps,
} from "./WalletSignInDialog";

export { SIGN_IN_PLAIN_COPY, WalletSignInDialogView, type WalletSignInDialogViewProps };

export interface WalletSignInTriggerViewProps {
  config: ChainConfig;
  account?: Address;
  state: WalletSessionState;
  onOpenModal: () => void;
  /**
   * False when the connected wallet has no vault yet. Sign-in only unlocks private agent details for a vault, so a
   * new user is not asked to sign in before it can do anything. A signed-in session always shows.
   */
  hasVault?: boolean;
}

/**
 * Header HUD trigger button for Wallet Sign-In.
 * Hidden completely when sign-in is unavailable on this origin (such as pages.dev previews),
 * when no wallet is connected, or during the initial capability check.
 */
export function WalletSignInTriggerView({
  config,
  account,
  state,
  onOpenModal,
  hasVault = true,
}: WalletSignInTriggerViewProps) {
  if (!hasVault && state.status !== "signed-in" && state.status !== "signing-in") return null;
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
    <button
      type="button"
      className={`game-btn game-btn-hud ff-signin-hud-btn ${isSignedIn ? "game-btn-parchment is-signed-in" : "game-btn-wood"}`}
      onClick={onOpenModal}
      aria-haspopup="dialog"
      title={
        isSignedIn
          ? `Signed in on ${config.name} as ${shortAddress(state.address)}`
          : "Sign a message to see your private agent details"
      }
    >
      {isSignedIn ? (
        <span className="ff-signin-dot" aria-hidden="true" />
      ) : (
        <Icon name="lock" />
      )}
      <span>{triggerLabel}</span>
    </button>
  );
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
  onConnectWallet?: () => void;
}

/**
 * Combined pure presentational view pairing the header trigger (hidden when disconnected/unavailable)
 * with the dialog rendered outside the account gate so disconnected sign-in CTAs show a connect prompt.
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
  onConnectWallet,
}: WalletSignInControlViewProps) {
  return (
    <>
      <WalletSignInTriggerView
        config={config}
        account={account}
        state={state}
        onOpenModal={onOpenModal}
      />
      <WalletSignInDialogView
        config={config}
        account={account}
        state={state}
        modalOpen={modalOpen}
        onCloseModal={onCloseModal}
        onSignIn={onSignIn}
        onSignOut={onSignOut}
        onConnectWallet={onConnectWallet}
      />
    </>
  );
}

/**
 * Connected header trigger wired to FarmContext and WalletSessionContext.
 * The dialog itself is mounted once by WalletSessionProvider outside the header's connected-account gate.
 */
export function WalletSignInControl() {
  const { config, account } = useFarm();
  const presence = useVaultPresence();
  const { state, openModal } = useWalletSessionContext();

  return (
    <WalletSignInTriggerView
      config={config}
      account={account}
      state={state}
      onOpenModal={openModal}
      hasVault={presence !== "none"}
    />
  );
}
