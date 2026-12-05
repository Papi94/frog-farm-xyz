import manifest from "../../public/agents/v1/manifest.json";

/** Single repository URL constant for all GitHub links across the app. */
export const REPO_URL = manifest.binary.source.repository.replace(/\/+$/, "");

/** Direct GitHub folder URL (`tree/main/...`) derived from `REPO_URL`. */
export function repoTreeUrl(repoRelativePath: string): string {
  const clean = repoRelativePath.replace(/^\/+|\/+$/g, "");
  return `${REPO_URL}/tree/main/${clean}`;
}

/** Direct GitHub file URL (`blob/main/...`) derived from `REPO_URL`. */
export function repoBlobUrl(repoRelativePath: string): string {
  const clean = repoRelativePath.replace(/^\/+|\/+$/g, "");
  return `${REPO_URL}/blob/main/${clean}`;
}

export interface ByoManifestReleaseShape {
  signatureStatus?: string | null;
  binary?: {
    source?: {
      commit?: string | null;
    };
  };
}

/**
 * True only when the served agent manifest is signed AND pins a build commit.
 * Until a release is signed, BYO UI copy stays honest about pairing and practice mode only.
 */
export function isSignedByoRelease(data: ByoManifestReleaseShape = manifest): boolean {
  const status = typeof data.signatureStatus === "string" ? data.signatureStatus.trim().toUpperCase() : "";
  const commit = typeof data.binary?.source?.commit === "string" ? data.binary.source.commit.trim() : "";
  return status === "SIGNED" && commit.length > 0;
}

/** Single flag driven by the served manifest: flips BYO copy from practice preview to live trading once signed. */
export const BYO_RELEASE_SIGNED = isSignedByoRelease();

/** Repository path to the pinned hosted skill source file. */
export const HOSTED_SKILL_REPO_PATH = "apps/web/public/agents/v1/0.1.0/SKILL.md";
export const HOSTED_SKILL_SOURCE_URL = repoBlobUrl(HOSTED_SKILL_REPO_PATH);
