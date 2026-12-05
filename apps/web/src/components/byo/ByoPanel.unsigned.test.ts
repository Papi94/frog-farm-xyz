import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Serve an unsigned copy of the real manifest to every importer (config/repo and byoView) in this file only.
vi.mock("../../../public/agents/v1/manifest.json", async (importOriginal) => {
  const original = (await importOriginal()) as { default: Record<string, unknown> };
  return { default: { ...original.default, signatureStatus: "UNSIGNED" } };
});

const { ByoPanel, readManifestMeta } = await import("./index");
const { BYO_RELEASE_SIGNED } = await import("@/config/repo");
const { default: realManifest } = await vi.importActual<{
  default: { releaseKey: { fingerprint: string } };
}>("../../../public/agents/v1/manifest.json");

describe("ByoPanel with an unsigned manifest", () => {
  it("hides the release key line and prints practice only in the fine print", () => {
    expect(BYO_RELEASE_SIGNED).toBe(false);
    const meta = readManifestMeta();
    expect(meta.isSignedRelease).toBe(false);
    expect(meta.signatureStatus).toBe("UNSIGNED");
    expect(meta.releaseKeyFingerprint).toBeNull();

    const html = renderToStaticMarkup(createElement(ByoPanel, { chainId: 296 }));
    const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

    expect(html).not.toContain("data-byo-release-key");
    expect(text).not.toContain("Release key:");
    expect(text).not.toContain("Copy key");
    expect(html).not.toContain(realManifest.releaseKey.fingerprint);
    expect(text).toContain(`· practice only · Testnet only`);
    expect(text).not.toContain("· signed ·");
    expect(text).not.toContain("UNSIGNED");
  });
});
