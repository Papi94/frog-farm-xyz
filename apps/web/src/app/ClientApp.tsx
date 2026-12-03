"use client";

import dynamic from "next/dynamic";

// The app reads the injected wallet and localStorage, so it renders only in the browser.
const FarmApp = dynamic(() => import("@/components/FarmApp").then((m) => m.FarmApp), {
  ssr: false,
  loading: () => <main className="page">Loading Frog Farm…</main>,
});

export function ClientApp() {
  return <FarmApp />;
}
