import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
// Order matters: the prototype's base styles, its page modules, then the shared component layer, then app additions.
import "@/styles/base.css";
import "@/styles/flows.css";
import "@/styles/workspace.css";
import "@/styles/components.css";
import "@/styles/app.css";
import "@/styles/farm.css";
import "@/styles/permit-management.css";
import "@/styles/ledger.css";
import "@/styles/home.css";

export const metadata: Metadata = {
  title: "Frog Farm · Your farm. Your rules.",
  description: "User-owned smart vaults. Your keys, your funds, delegated actions only.",
  icons: { icon: { url: "/art/favicon.svg", type: "image/svg+xml" } },
};

export const viewport: Viewport = { themeColor: "#173b28" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
