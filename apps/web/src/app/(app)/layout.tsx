import type { ReactNode } from "react";

/** ClientShell now lives in RootLayout so / and every in-world screen share one persistent game shell. */
export default function AppLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
