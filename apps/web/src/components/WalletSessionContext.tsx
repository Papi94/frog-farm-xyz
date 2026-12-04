"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { useFarm } from "@/components/FarmContext";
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

/**
 * Shares one wallet sign-in session for the active chain across the header control,
 * wallet dialog, Vault dashboard, and Activity/Report withheld placeholders.
 */
export function WalletSessionProvider({ children }: { children: ReactNode }) {
  const { config } = useFarm();
  const { state, signIn, signOut } = useWalletSession(config);
  const [modalOpen, setModalOpen] = useState(false);

  const openModal = useCallback(() => setModalOpen(true), []);
  const closeModal = useCallback(() => setModalOpen(false), []);

  const value = useMemo<WalletSessionContextValue>(
    () => ({ state, signIn, signOut, modalOpen, openModal, closeModal }),
    [state, signIn, signOut, modalOpen, openModal, closeModal],
  );

  return <WalletSessionContext.Provider value={value}>{children}</WalletSessionContext.Provider>;
}

export function useWalletSessionContext(): WalletSessionContextValue {
  return useContext(WalletSessionContext);
}
