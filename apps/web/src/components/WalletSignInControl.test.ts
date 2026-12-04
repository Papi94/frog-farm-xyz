import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { getChainConfig } from "@/config/chains";
import { detailsAccess } from "@/lib/auth/gated";
import type { WalletSessionState } from "@/lib/auth/session";
import type { GroupedActivityItem } from "@/lib/indexer/activity";
import type { HeartbeatReport } from "@/lib/indexer/heartbeat";
import { failedProof } from "@/lib/reports/verify";
import { Heartbeat } from "./plan/Heartbeat";
import { ProofPill } from "./plan/ProofPill";
import { VaultActivityFeed } from "./vault/VaultActivityFeed";
import { reportRecordKey } from "./vault/vaultAdapters";
import { SIGN_IN_PLAIN_COPY, WalletSignInControlView } from "./WalletSignInControl";
import { WithheldDetailsNotice } from "./WithheldDetailsNotice";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const hedera = getChainConfig(296)!;
const ACCOUNT = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9" as Address;
const OTHER_ACCOUNT = "0x000000000000000000000000000000000000beef" as Address;
const VAULT = "0xeA9B64646F18E6fe5970A294Cd92A988E452Fa57" as Address;
const noop = () => {};

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

const WITHHELD_PROOF = failedProof(
  "withheld",
  {},
  { grantId: "1", sequence: "4", reporter: OTHER_ACCOUNT },
);

const WITHHELD_RECORD = {
  chainId: 296,
  schemaVersion: "1" as const,
  receivedAt: 1767000000,
  payloadBase64: "",
  signature: `0x${"11".repeat(65)}` as `0x${string}`,
  report: {
    vault: VAULT,
    grantId: "1",
    operator: OTHER_ACCOUNT,
    sequence: "4",
    issuedAt: "1767000000",
    kind: "hold" as const,
    reporter: OTHER_ACCOUNT,
    payloadHash: `0x${"22".repeat(32)}` as `0x${string}`,
  },
  authorization: {
    chainId: 296,
    schemaVersion: "1" as const,
    signature: `0x${"33".repeat(65)}` as `0x${string}`,
    authorization: {
      vault: VAULT,
      grantId: "1",
      operator: OTHER_ACCOUNT,
      reporter: OTHER_ACCOUNT,
      nonce: "1",
      expiresAt: "1770000000",
    },
  },
};

describe("WalletSignInControlView and WithheldDetailsNotice (PR #78 UI)", () => {
  it("hides the header control completely when unavailable (pages.dev cross-site), disconnected, or checking", () => {
    const hiddenStates: WalletSessionState[] = [
      { status: "unavailable", reason: "cross-site" },
      { status: "unavailable", reason: "not-enabled" },
      { status: "unavailable", reason: "no-indexer" },
      { status: "disconnected" },
      { status: "checking" },
    ];

    for (const state of hiddenStates) {
      const html = renderToStaticMarkup(
        createElement(WalletSignInControlView, {
          config: hedera,
          account: state.status === "disconnected" ? undefined : ACCOUNT,
          state,
          modalOpen: true,
          onOpenModal: noop,
          onCloseModal: noop,
          onSignIn: noop,
          onSignOut: noop,
        }),
      );
      expect(html, `Expected hidden control for ${state.status}`).toBe("");
    }
  });

  it("renders Sign in control and exact plain signing copy when connected and signed out", () => {
    const html = renderToStaticMarkup(
      createElement(WalletSignInControlView, {
        config: hedera,
        account: ACCOUNT,
        state: { status: "signed-out" },
        modalOpen: true,
        onOpenModal: noop,
        onCloseModal: noop,
        onSignIn: noop,
        onSignOut: noop,
      }),
    );
    const text = stripTags(html);

    expect(text).toContain("Sign in");
    expect(text).toContain("Sign in with your wallet");
    expect(text).toContain(SIGN_IN_PLAIN_COPY);
    expect(text).toContain("Sign this message to unlock your private agent details. It is not a transaction and moves no funds.");
    expect(text).toContain("Free · no gas, no on-chain transaction");
  });

  it("renders session state, Sign out, and Sign out everywhere when signed in", () => {
    const html = renderToStaticMarkup(
      createElement(WalletSignInControlView, {
        config: hedera,
        account: ACCOUNT,
        state: {
          status: "signed-in",
          address: ACCOUNT,
          expiresAt: "2027-01-10T12:00:00.000Z",
          csrfToken: "csrf-placeholder",
        },
        modalOpen: true,
        onOpenModal: noop,
        onCloseModal: noop,
        onSignIn: noop,
        onSignOut: noop,
      }),
    );
    const text = stripTags(html);

    expect(text).toContain("Signed in");
    expect(text).toContain("Private details session");
    expect(text).toContain("Sign out");
    expect(text).toContain("Sign out everywhere");
    expect(text).toContain("2027-01-10 12:00 UTC");
  });

  it("renders Switch sign-in and calm error notices cleanly", () => {
    const otherHtml = renderToStaticMarkup(
      createElement(WalletSignInControlView, {
        config: hedera,
        account: ACCOUNT,
        state: { status: "other-account", address: OTHER_ACCOUNT },
        modalOpen: true,
        onOpenModal: noop,
        onCloseModal: noop,
        onSignIn: noop,
        onSignOut: noop,
      }),
    );
    const otherText = stripTags(otherHtml);
    expect(otherText).toContain("Switch sign-in");
    expect(otherText).toContain("Currently signed in as");

    const errorHtml = renderToStaticMarkup(
      createElement(WalletSignInControlView, {
        config: hedera,
        account: ACCOUNT,
        state: { status: "error", message: "Signing was cancelled." },
        modalOpen: true,
        onOpenModal: noop,
        onCloseModal: noop,
        onSignIn: noop,
        onSignOut: noop,
      }),
    );
    expect(stripTags(errorHtml)).toContain("Signing was cancelled.");
  });

  it("renders Sign in to see details placeholders for withheld payloads across Heartbeat, ProofPill, and VaultActivityFeed", () => {
    const signedOut: WalletSessionState = { status: "signed-out" };
    const previewUnavailable: WalletSessionState = { status: "unavailable", reason: "cross-site" };
    const signedInOwnerMismatch: WalletSessionState = {
      status: "signed-in",
      address: OTHER_ACCOUNT,
      expiresAt: "2027-01-10T12:00:00.000Z",
      csrfToken: "csrf-placeholder",
    };

    // ProofPill shows calm private-details state and never fabricates verification
    const pillHtml = renderToStaticMarkup(
      createElement(ProofPill, {
        proof: WITHHELD_PROOF,
        expectedSettingsHash: `0x${"aa".repeat(32)}`,
        defaultOpen: true,
      }),
    );
    const pillText = stripTags(pillHtml);
    expect(pillText).toContain("Signed · details private");
    expect(pillText).not.toContain("Matches your signed settings");
    expect(pillText).not.toContain("Verified in your browser");

    // Heartbeat renders "Sign in to see details" when payload is withheld
    const hbHtml = renderToStaticMarkup(
      createElement(Heartbeat, {
        liveness: { status: "live", lastCheckAt: "1767000000", nextCheckAt: "1767003600" },
        report: null,
        proof: WITHHELD_PROOF,
        detailsAccess: detailsAccess(true, signedOut),
        onSignIn: noop,
      }),
    );
    const hbText = stripTags(hbHtml);
    expect(hbText).toContain("Sign in to see details");
    expect(hbText).toContain("Signed · details private");

    // Preview origin shows calm non-scary message with no sign-in button
    const previewHtml = renderToStaticMarkup(
      createElement(WithheldDetailsNotice, {
        access: detailsAccess(true, previewUnavailable),
        onSignIn: noop,
      }),
    );
    const previewText = stripTags(previewHtml);
    expect(previewText).toContain("Private details hidden on this preview");
    expect(previewHtml).not.toContain("<button");

    // Non-owner signed in sees calm owner-only notice
    const ownerOnlyHtml = renderToStaticMarkup(
      createElement(WithheldDetailsNotice, {
        access: detailsAccess(true, signedInOwnerMismatch),
        onSignIn: noop,
      }),
    );
    expect(stripTags(ownerOnlyHtml)).toContain("Private to the vault owner");
    expect(ownerOnlyHtml).not.toContain("<button");

    // VaultActivityFeed renders withheld placeholder on coalesced checks row
    const checksItem: GroupedActivityItem = {
      id: "checks-1",
      kind: "checks",
      grantId: "1",
      count: "3",
      from: "1766996400",
      to: "1767000000",
      state: "holding",
      reasonCode: "withheld",
      latest: WITHHELD_RECORD,
    };
    const verifiedMap = new Map<string, HeartbeatReport>([
      [reportRecordKey(WITHHELD_RECORD), { record: WITHHELD_RECORD, result: WITHHELD_PROOF }],
    ]);
    const feedHtml = renderToStaticMarkup(
      createElement(VaultActivityFeed, {
        items: [checksItem],
        status: "ready",
        config: hedera,
        verifiedReports: verifiedMap,
        walletSession: signedOut,
        onSignIn: noop,
      }),
    );
    const feedText = stripTags(feedHtml);
    expect(feedText).toContain("Sign in to see details");
    expect(feedText).toContain("Signed · details private");
  });

  it("keeps apps/web/src/styles/wallet-signin.css strictly token-only with zero hardcoded colors", () => {
    const css = readFileSync(path.join(REPO_ROOT, "apps/web/src/styles/wallet-signin.css"), "utf8");
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(stripped).not.toMatch(/\brgba?\s*\(/i);
    expect(stripped).not.toMatch(/\bhsla?\s*\(/i);
  });
});
