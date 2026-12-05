"use client";

import dynamic from "next/dynamic";
import type { ReactNode } from "react";
import { Providers } from "@/app/providers";
import { art } from "@/art/manifest";
import { AppShell } from "./AppShell";
import { FarmProvider } from "./FarmContext";
import { PendingRequestsProvider } from "./PendingRequestsContext";
import { SpotArt } from "./SpotArt";
import { WalletSessionProvider } from "./WalletSessionContext";

function Shell({ children }: { children: ReactNode }) {
  return (
    <Providers>
      <FarmProvider>
        <WalletSessionProvider>
          <PendingRequestsProvider>
            <AppShell>{children}</AppShell>
          </PendingRequestsProvider>
        </WalletSessionProvider>
      </FarmProvider>
    </Providers>
  );
}

// The app reads the injected wallet and localStorage, so it renders only in the browser.
export const ClientShell = dynamic(() => Promise.resolve(Shell), {
  ssr: false,
  loading: () => (
    <div className="game-boot">
      <div className="game-boot-card" role="status">
        <SpotArt asset={art.seedSatchel} className="game-boot-art" />
        <p>Opening the farm gate…</p>
      </div>
    </div>
  ),
});
