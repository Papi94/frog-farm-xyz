import type { Metadata } from "next";
import { DocsHome } from "@/docs/DocsHome";
import { DocsShell } from "@/docs/DocsShell";

export const metadata: Metadata = {
  title: "Docs · Frog Farm",
  description: "How Frog Farm works: your vault, trading agents, signed permissions, and the price check.",
};

export default function DocsIndexPage() {
  return (
    <DocsShell currentSlug={null} currentTitle="Overview">
      <DocsHome />
    </DocsShell>
  );
}
