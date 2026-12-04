import type { ReactNode } from "react";
import "@/styles/docs.css";

/** Dedicated stylesheet scope for the Field Guide so RootLayout stays untouched. */
export default function DocsLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
