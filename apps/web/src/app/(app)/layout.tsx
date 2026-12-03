import type { ReactNode } from "react";
import { ClientShell } from "@/components/ClientShell";

/** App screens share one client-only shell, so the wallet connection and read cache persist across navigation. */
export default function AppLayout({ children }: { children: ReactNode }) {
  return <ClientShell>{children}</ClientShell>;
}
