"use client";

import dynamic from "next/dynamic";
import type { ReactNode } from "react";
import { Providers } from "@/app/providers";
import { AppShell } from "./AppShell";
import { FarmProvider } from "./FarmContext";

function Shell({ children }: { children: ReactNode }) {
  return (
    <Providers>
      <FarmProvider>
        <AppShell>{children}</AppShell>
      </FarmProvider>
    </Providers>
  );
}

// The app reads the injected wallet and localStorage, so it renders only in the browser.
export const ClientShell = dynamic(() => Promise.resolve(Shell), {
  ssr: false,
  loading: () => (
    <main className="app-main">
      <p className="muted">Loading Frog Farm…</p>
    </main>
  ),
});
