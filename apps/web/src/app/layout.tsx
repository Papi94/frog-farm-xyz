import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { ClientShell } from "@/components/ClientShell";
import { HOME_PROMISE, SHARE_DESCRIPTION } from "@/lib/homeCopy";
// Order matters: base tokens, legacy screen styles, then our cohesive game world shell & home layer.
import "@/styles/base.css";
import "@/styles/flows.css";
import "@/styles/workspace.css";
import "@/styles/components.css";
import "@/styles/app.css";
import "@/styles/farm.css";
import "@/styles/permit-management.css";
import "@/styles/ledger.css";
import "@/styles/home.css";
import "@/styles/game.css";
import "@/styles/byo-home.css";
import "@/styles/wallet-signin.css";
import "@/styles/requests-inbox.css";

/** Link preview image: the hero art cropped to 1200x630 (public/og). */
const SHARE_IMAGE = {
  url: "/og/frog-farm-1200x630.jpg",
  width: 1200,
  height: 630,
  alt: "Frog Farm: a frog farmer at the fence while two Farmhands work the field",
};

export const metadata: Metadata = {
  metadataBase: new URL("https://frogfarm.xyz"),
  title: `Frog Farm · ${HOME_PROMISE}`,
  description: SHARE_DESCRIPTION,
  openGraph: {
    title: `Frog Farm · ${HOME_PROMISE}`,
    description: SHARE_DESCRIPTION,
    siteName: "Frog Farm",
    type: "website",
    images: [SHARE_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: `Frog Farm · ${HOME_PROMISE}`,
    description: SHARE_DESCRIPTION,
    images: [SHARE_IMAGE],
  },
  icons: { icon: { url: "/art/favicon.svg", type: "image/svg+xml" } },
};

export const viewport: Viewport = { themeColor: "#162e20" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preload" as="image" href="/art/farm-world-bg-home.webp" fetchPriority="high" />
        <link rel="preload" as="image" href="/art/custom-agent-farmhand.webp" fetchPriority="high" />
        <link rel="preload" as="image" href="/art/farmhand-weathervane.webp" />
        <link rel="preload" as="image" href="/art/farmhand-trench-digger.webp" />
        <link rel="preload" as="image" href="/art/contract-scroll-seal.webp" />
      </head>
      <body>
        <ClientShell>{children}</ClientShell>
      </body>
    </html>
  );
}
