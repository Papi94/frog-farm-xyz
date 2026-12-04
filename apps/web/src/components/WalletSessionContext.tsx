"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useFarm } from "@/components/FarmContext";
import { ConnectWalletModal } from "@/components/GameModals";
import { PoliteStatus } from "@/components/ui";
import { WalletSignInDialogView } from "@/components/WalletSignInDialog";
import type { WalletSessionState } from "@/lib/auth/session";
import { useWalletSession } from "@/lib/auth/useWalletSession";

export interface WalletSessionContextValue {
  state: WalletSessionState;
  signIn: () => Promise<void>;
  signOut: (everywhere?: boolean) => Promise<void>;
  modalOpen: boolean;
  openModal: () => void;
  closeModal: () => void;
}

const UNAVAILABLE_SESSION: WalletSessionContextValue = {
  state: { status: "unavailable", reason: "no-indexer" },
  signIn: async () => {},
  signOut: async () => {},
  modalOpen: false,
  openModal: () => {},
  closeModal: () => {},
};

const WalletSessionContext = createContext<WalletSessionContextValue>(UNAVAILABLE_SESSION);

/** Pure helper describing whether the sign-in modal should close when wallet account or chain changes. */
export function shouldResetSignInModal(
  prev: { account?: string; chainId: number },
  next: { account?: string; chainId: number },
): boolean {
  return (
    (prev.account?.toLowerCase() ?? "") !== (next.account?.toLowerCase() ?? "") ||
    prev.chainId !== next.chainId
  );
}

/** Plain status announcement reserved for session-state transitions (not individual feed items). */
export function sessionAnnouncementFor(
  prev: WalletSessionState["status"] | undefined,
  next: WalletSessionState["status"],
): string {
  if (!prev || prev === next) return "";
  if (next === "signed-in") return "Signed in for private agent details.";
  if (prev === "signed-in" && (next === "signed-out" || next === "disconnected")) {
    return "Signed out of private agent details.";
  }
  if (next === "other-account") return "Connected wallet differs from the signed-in session.";
  return "";
}

/**
 * Shares one wallet sign-in session for the active chain across the header control,
 * wallet dialog, Vault dashboard, and Activity/Report withheld placeholders.
 * Mounts the sign-in dialog outside the header's connected-account gate and resets
 * modal state whenever the wallet disconnects, switches accounts, or changes chains.
 */
export function WalletSessionProvider({ children }: { children: ReactNode }) {
  const { config, account } = useFarm();
  const { state, signIn, signOut } = useWalletSession(config);
  const identity = useMemo(() => ({ account, chainId: config.id }), [account, config.id]);
  const [openModalIdentity, setOpenModalIdentity] = useState<{ account?: string; chainId: number } | null>(null);
  const [connectModalIdentity, setConnectModalIdentity] = useState<{ account?: string; chainId: number } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const prevStatusRef = useRef<WalletSessionState["status"]>(state.status);

  const modalOpen = openModalIdentity !== null && !shouldResetSignInModal(openModalIdentity, identity);
  const connectModalOpen =
    connectModalIdentity !== null && !shouldResetSignInModal(connectModalIdentity, identity);

  const openModal = useCallback(() => setOpenModalIdentity(identity), [identity]);
  const closeModal = useCallback(() => setOpenModalIdentity(null), []);
  const handleConnectFromSignIn = useCallback(() => {
    setOpenModalIdentity(null);
    setConnectModalIdentity(identity);
  }, [identity]);

  useEffect(() => {
    const message = sessionAnnouncementFor(prevStatusRef.current, state.status);
    prevStatusRef.current = state.status;
    if (!message) return;
    const timer = window.setTimeout(() => setAnnouncement(message), 0);
    return () => window.clearTimeout(timer);
  }, [state.status]);

  const value = useMemo<WalletSessionContextValue>(
    () => ({ state, signIn, signOut, modalOpen, openModal, closeModal }),
    [state, signIn, signOut, modalOpen, openModal, closeModal],
  );

  return (
    <WalletSessionContext.Provider value={value}>
      {children}
      <PoliteStatus>{announcement}</PoliteStatus>
      <WalletSignInDialogView
        config={config}
        account={account}
        state={state}
        modalOpen={modalOpen}
        onCloseModal={closeModal}
        onConnectWallet={handleConnectFromSignIn}
        onSignIn={() => {
          void signIn().then(() => closeModal()).catch(() => {});
        }}
        onSignOut={(everywhere = false) => {
          void signOut(everywhere).then(() => closeModal()).catch(() => {});
        }}
      />
      {connectModalOpen && <ConnectWalletModal onClose={() => setConnectModalIdentity(null)} />}
    </WalletSessionContext.Provider>
  );
}

export function useWalletSessionContext(): WalletSessionContextValue {
  return useContext(WalletSessionContext);
}
