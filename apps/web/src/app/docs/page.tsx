import type { Metadata } from "next";
import { DocsHome } from "@/docs/DocsHome";
import { DocsShell } from "@/docs/DocsShell";

export const metadata: Metadata = {
  title: "Field Guide · Frog Farm",
  description: "Plain guides to Frog Farm vaults, Farmhands, signed permits, and Price Guard.",
};

export default function DocsIndexPage() {
  return (
    <DocsShell currentSlug={null} currentTitle="Field Guide cover">
      <DocsHome />
    </DocsShell>
  );
}
