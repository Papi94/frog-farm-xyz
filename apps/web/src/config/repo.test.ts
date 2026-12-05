import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { BYO_RELEASE_SIGNED, isSignedByoRelease, type ByoManifestReleaseShape } from "@/config/repo";

it("treats only a signed manifest with a pinned build commit as a signed release", () => {
  const realManifest = JSON.parse(
    readFileSync(path.resolve(__dirname, "../../public/agents/v1/manifest.json"), "utf8"),
  ) as ByoManifestReleaseShape;
  expect(realManifest.signatureStatus).toBe("signed");
  expect(isSignedByoRelease(realManifest)).toBe(true);
  expect(BYO_RELEASE_SIGNED).toBe(true);
  expect(isSignedByoRelease()).toBe(true);
  expect(isSignedByoRelease({ signatureStatus: "SIGNED", binary: { source: { commit: "abc1234" } } })).toBe(false);
  expect(isSignedByoRelease({ signatureStatus: "signed", binary: { source: { commit: null } } })).toBe(false);
  expect(isSignedByoRelease({ signatureStatus: "UNSIGNED", binary: { source: { commit: "abc1234" } } })).toBe(false);
  expect(isSignedByoRelease({ signatureStatus: "UNSIGNED", binary: { source: { commit: null } } })).toBe(false);
});
