"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { Address } from "viem";
import { chainConfigs, type ChainConfig } from "@/config/chains";
import {
  useOwnerPendingRequests,
  type RequestsBadgeSummary,
} from "@/lib/indexer/proposals";
import { useFarm, useFarmVaults } from "./FarmContext";
import { useWalletSessionContext } from "./WalletSessionContext";

export interface PendingRequestsContextValue {
  summary: RequestsBadgeSummary;
  targets: ReadonlyArray<{ chain: ChainConfig; vault: Address }>;
  isFetching: boolean;
}

const EMPTY_PENDING_REQUESTS: PendingRequestsContextValue = {
  summary: { kind: "none" },
  targets: [],
  isFetching: false,
};

const PendingRequestsContext = createContext<PendingRequestsContextValue>(EMPTY_PENDING_REQUESTS);

/**
 * Shares one multi-chain pending-proposals poll across AppShell, AgentsSubnav, and InboxScreen,
 * pausing automatically when the tab is hidden and clearing immediately on sign-out or wallet switch.
 */
export function PendingRequestsProvider({ children }: { children: ReactNode }) {
  const { config, account } = useFarm();
  const { list } = useFarmVaults();
  const walletSession = useWalletSessionContext();
  const activeVaultAddresses = useMemo(() => list.map((item) => item.vault), [list]);

  const { summary, targets, isFetching } = useOwnerPendingRequests(
    chainConfigs,
    config.id,
    activeVaultAddresses,
    account,
    walletSession.state,
  );

  const value = useMemo<PendingRequestsContextValue>(
    () => ({ summary, targets, isFetching }),
    [summary, targets, isFetching],
  );

  return (
    <PendingRequestsContext.Provider value={value}>
      {children}
    </PendingRequestsContext.Provider>
  );
}

export function usePendingRequests(): PendingRequestsContextValue {
  return useContext(PendingRequestsContext);
}
