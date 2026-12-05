import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address } from "viem";
import { afterEach, describe, expect, it } from "vitest";
import { getChainConfig } from "@/config/chains";
import { detailsAccess } from "@/lib/auth/gated";
import { credentialsFor, rememberSession, type WalletSessionState } from "@/lib/auth/session";
import {
  activeSessionForWallet,
  clearGatedQueries,
  GATED_QUERY_KEYS,
} from "@/lib/auth/useWalletSession";
import type { VaultState } from "@/lib/chainReads";
import type { GroupedActivityItem } from "@/lib/indexer/activity";
import type { HeartbeatReport } from "@/lib/indexer/heartbeat";
import type { HoldPayloadV2 } from "@/lib/reports/payload";
import type { ReportRow } from "@/lib/reports/stream";
import { failedProof, type Verified } from "@/lib/reports/verify";
import { WalletDialogSessionSection } from "./AppShell";
import { FarmhandReports, ReportEntry } from "./FarmhandReports";
import { Heartbeat } from "./plan/Heartbeat";
import { ProofPill } from "./plan/ProofPill";
import { VaultActivityFeed } from "./vault/VaultActivityFeed";
import { reportRecordKey } from "./vault/vaultAdapters";
import {
  sessionAnnouncementFor,
  shouldResetSignInModal,
} from "./WalletSessionContext";
import {
  SIGN_IN_PLAIN_COPY,
  WalletSignInControlView,
  WalletSignInDialogView,
  WalletSignInTriggerView,
} from "./WalletSignInControl";
import { WithheldDetailsNotice } from "./WithheldDetailsNotice";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const hedera = getChainConfig(296)!;
const ACCOUNT = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9" as Address;
const OTHER_ACCOUNT = "0x000000000000000000000000000000000000beef" as Address;
const VAULT = "0xeA9B64646F18E6fe5970A294Cd92A988E452Fa57" as Address;
const SETTINGS_HASH = `0x${"aa".repeat(32)}` as `0x${string}`;
const INDEXER_URL = "https://indexer-hedera.frogfarm.xyz";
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

const BAD_SIG_PROOF = failedProof(
  "bad-signature",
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

const PRIVATE_HOLD_PAYLOAD: HoldPayloadV2 = {
  schemaVersion: "2",
  strategy: { name: "trench-digger", version: "1" },
  provider: { name: "rules" },
  state: "waiting",
  reasonCode: "provider-hold",
  dryRun: false,
  checkedAt: "1767000000",
  nextCheckAt: "1767003600",
  settingsHash: SETTINGS_HASH,
  coalesce: { count: "1", sinceAt: "1767000000" },
  reasons: [
    {
      code: "x-owner-private-signal",
      fields: [{ key: "asset", kind: "symbol", value: "WETH" }],
    },
  ],
  checks: [{ name: "Price check", ok: true }],
  watch: [],
};

const VERIFIED_OWNER_PROOF: Verified = {
  status: "verified",
  verified: true,
  grantId: "1",
  sequence: "4",
  reporter: OTHER_ACCOUNT,
  operator: OTHER_ACCOUNT,
  settingsHash: SETTINGS_HASH,
  eip712: {},
  proof: {},
  payload: { kind: "hold", value: PRIVATE_HOLD_PAYLOAD },
};

const VERIFIED_DISPLAY_ROW_RESULT: ReportRow["result"] = {
  ...VERIFIED_OWNER_PROOF,
  payload: {
    kind: "hold",
    value: { ...PRIVATE_HOLD_PAYLOAD, summary: "Private owner strategy note" },
  },
};

const SAMPLE_VAULT_STATE: VaultState = {
  address: VAULT,
  owner: ACCOUNT,
  nextGrantId: 2n,
  grants: [],
  omittedGrants: 0n,
  tokens: [],
  adapters: [],
  nowSeconds: 1767000000n,
};

afterEach(() => {
  rememberSession(INDEXER_URL, undefined);
});

describe("WalletSignInControlView and WithheldDetailsNotice (PR #78 UI)", () => {
  it("hides the header trigger completely when unavailable (pages.dev cross-site), disconnected, or checking", () => {
    const hiddenStates: WalletSessionState[] = [
      { status: "unavailable", reason: "cross-site" },
      { status: "unavailable", reason: "not-enabled" },
      { status: "unavailable", reason: "no-indexer" },
      { status: "disconnected" },
      { status: "checking" },
    ];

    for (const state of hiddenStates) {
      const triggerHtml = renderToStaticMarkup(
        createElement(WalletSignInTriggerView, {
          config: hedera,
          account: state.status === "disconnected" ? undefined : ACCOUNT,
          state,
          onOpenModal: noop,
        }),
      );
      expect(triggerHtml, `Expected hidden header trigger for ${state.status}`).toBe("");

      const closedControlHtml = renderToStaticMarkup(
        createElement(WalletSignInControlView, {
          config: hedera,
          account: state.status === "disconnected" ? undefined : ACCOUNT,
          state,
          modalOpen: false,
          onOpenModal: noop,
          onCloseModal: noop,
          onSignIn: noop,
          onSignOut: noop,
        }),
      );
      expect(closedControlHtml, `Expected empty closed control for ${state.status}`).toBe("");
    }
  });

  it("renders a working Connect wallet dialog when disconnected and resets modal state on account/chain changes", () => {
    const html = renderToStaticMarkup(
      createElement(WalletSignInDialogView, {
        config: hedera,
        account: undefined,
        state: { status: "disconnected" },
        modalOpen: true,
        onCloseModal: noop,
        onSignIn: noop,
        onSignOut: noop,
        onConnectWallet: noop,
      }),
    );
    const text = stripTags(html);

    expect(text).toContain("Connect wallet to sign in");
    expect(text).toContain("Connect wallet");
    expect(text).toContain(SIGN_IN_PLAIN_COPY);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');

    // Modal state resets on disconnect, reconnect, wallet switch, and chain switch.
    expect(shouldResetSignInModal({ account: undefined, chainId: 296 }, { account: ACCOUNT, chainId: 296 })).toBe(true);
    expect(shouldResetSignInModal({ account: ACCOUNT, chainId: 296 }, { account: undefined, chainId: 296 })).toBe(true);
    expect(shouldResetSignInModal({ account: ACCOUNT, chainId: 296 }, { account: OTHER_ACCOUNT, chainId: 296 })).toBe(true);
    expect(shouldResetSignInModal({ account: ACCOUNT, chainId: 296 }, { account: ACCOUNT, chainId: 84532 })).toBe(true);
    expect(
      shouldResetSignInModal(
        { account: ACCOUNT, chainId: 296 },
        { account: ACCOUNT.toLowerCase(), chainId: 296 },
      ),
    ).toBe(false);
  });

  it("renders Sign in control and exact plain signing copy when connected and signed out, with Modal accessibility attributes", () => {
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

    // Modal accessibility contract: role="dialog", aria-modal="true", aria-labelledby matching heading id, Close button label.
    const labelledBy = html.match(/role="dialog"[^>]*aria-modal="true"[^>]*aria-labelledby="([^"]+)"/);
    expect(labelledBy).not.toBeNull();
    expect(html).toContain(`<h2 id="${labelledBy![1]}">Sign in with your wallet</h2>`);
    expect(html).toContain('tabIndex="-1"'.toLowerCase());
    expect(html).toContain('aria-label="Close dialog"');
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

  it("renders Switch sign-in and calm error notices cleanly, and handles other-account and signing-in explicitly in the wallet dialog", () => {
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

    // Wallet dialog explicitly handles other-account and signing-in instead of labeling them "Signed out".
    const walletOtherHtml = renderToStaticMarkup(
      createElement(WalletDialogSessionSection, {
        state: { status: "other-account", address: OTHER_ACCOUNT },
        onOpenSignIn: noop,
        onSignOut: noop,
      }),
    );
    const walletOtherText = stripTags(walletOtherHtml);
    expect(walletOtherText).toContain("Different wallet");
    expect(walletOtherText).toContain("Currently signed in as");
    expect(walletOtherText).toContain("Switch sign-in");
    expect(walletOtherText).not.toContain("Signed out");

    const walletPendingHtml = renderToStaticMarkup(
      createElement(WalletDialogSessionSection, {
        state: { status: "signing-in" },
        onOpenSignIn: noop,
        onSignOut: noop,
      }),
    );
    const walletPendingText = stripTags(walletPendingHtml);
    expect(walletPendingText).toContain("Signing in…");
    expect(walletPendingHtml).toContain("disabled");
    expect(walletPendingText).not.toContain("Signed out");
  });

  it("uses role=\"note\" rather than role=\"status\" on WithheldDetailsNotice and reserves status announcements for session transitions", () => {
    const noticeHtml = renderToStaticMarkup(
      createElement(WithheldDetailsNotice, {
        access: "sign-in",
        onSignIn: noop,
      }),
    );
    expect(noticeHtml).toContain('role="note"');
    expect(noticeHtml).not.toContain('role="status"');

    expect(sessionAnnouncementFor("signed-out", "signed-in")).toContain("Signed in");
    expect(sessionAnnouncementFor("signed-in", "signed-out")).toContain("Signed out");
    expect(sessionAnnouncementFor("signed-out", "signed-out")).toBe("");
  });

  it("never presents an unverified or failed-signature empty-payload report as signed in VaultActivityFeed", () => {
    const signedOut: WalletSessionState = { status: "signed-out" };
    const checksItem: GroupedActivityItem = {
      id: "checks-bad-sig",
      kind: "checks",
      grantId: "1",
      count: "2",
      from: "1766996400",
      to: "1767000000",
      state: "holding",
      reasonCode: "withheld",
      latest: WITHHELD_RECORD,
    };
    const tradeItem: GroupedActivityItem = {
      id: "trade-bad-sig",
      kind: "trade",
      grantId: "1",
      side: "buy",
      tokenIn: hedera.tokens[0].address,
      tokenOut: hedera.tokens[1].address,
      amountIn: "10000000",
      amountOut: "100000",
      minAmountOut: "95000",
      txHash: `0x${"44".repeat(32)}` as `0x${string}`,
      block: 43922302,
      time: "1767000000",
      reports: [WITHHELD_RECORD],
    };

    // 1. Failed signature on empty payload: MUST NOT say "signed and recorded" or "Sign in to see details".
    const failedMap = new Map<string, HeartbeatReport>([
      [reportRecordKey(WITHHELD_RECORD), { record: WITHHELD_RECORD, result: BAD_SIG_PROOF }],
    ]);
    const failedFeedHtml = renderToStaticMarkup(
      createElement(VaultActivityFeed, {
        items: [checksItem, tradeItem],
        status: "ready",
        config: hedera,
        verifiedReports: failedMap,
        walletSession: signedOut,
        onSignIn: noop,
      }),
    );
    const failedFeedText = stripTags(failedFeedHtml);
    expect(failedFeedText).not.toContain("This check is signed and recorded");
    expect(failedFeedText).not.toContain("Sign in to see details");
    expect(failedFeedText).not.toContain("Signed · details private");
    expect(failedFeedText).toContain("Details unavailable: report signature could not be verified.");
    expect(failedFeedText).toMatch(/Checking signature…|Signature did not verify/);

    // 2. No proof yet on empty payload: neutral checking/unavailable state, NEVER "signed and recorded".
    const pendingFeedHtml = renderToStaticMarkup(
      createElement(VaultActivityFeed, {
        items: [checksItem, tradeItem],
        status: "ready",
        config: hedera,
        verifiedReports: new Map(),
        walletSession: signedOut,
        onSignIn: noop,
      }),
    );
    const pendingFeedText = stripTags(pendingFeedHtml);
    expect(pendingFeedText).not.toContain("This check is signed and recorded");
    expect(pendingFeedText).not.toContain("Sign in to see details");
    expect(pendingFeedText).not.toContain("Signed · details private");
    expect(pendingFeedText).toContain("Details unavailable while signature check runs.");
    expect(pendingFeedText).toContain("Checking signature…");

    // 3. Verifier-confirmed "withheld" proof: shows signed withheld notice on both checks and trade rows.
    const verifiedWithheldMap = new Map<string, HeartbeatReport>([
      [reportRecordKey(WITHHELD_RECORD), { record: WITHHELD_RECORD, result: WITHHELD_PROOF }],
    ]);
    const withheldFeedHtml = renderToStaticMarkup(
      createElement(VaultActivityFeed, {
        items: [checksItem, tradeItem],
        status: "ready",
        config: hedera,
        verifiedReports: verifiedWithheldMap,
        walletSession: signedOut,
        onSignIn: noop,
      }),
    );
    const withheldFeedText = stripTags(withheldFeedHtml);
    expect(withheldFeedText).toContain("Sign in to see details");
    expect(withheldFeedText).toContain("Signed · details private");
  });

  it("removes cached owner-gated queries immediately on sign-out, Sign out everywhere, and wallet switch, and hides mismatched owner payloads in UI", async () => {
    const queryClient = new QueryClient();
    const aliceSession = {
      signedIn: true as const,
      chainId: 296,
      address: ACCOUNT,
      expiresAt: "2999-01-01T00:00:00Z",
      csrfToken: "c".repeat(32),
    };
    const nowMs = Date.parse("2026-12-05T12:00:00Z");

    const sampleKeys = [
      ["signed-reports", 296, INDEXER_URL, VAULT, "1", undefined, undefined, `include:${ACCOUNT.toLowerCase()}`],
      ["owner-gated", 296, VAULT, `include:${ACCOUNT.toLowerCase()}`],
      ["vault-indexer", "heartbeat", 296, INDEXER_URL, VAULT.toLowerCase(), "", `include:${ACCOUNT.toLowerCase()}`],
      ["vault-indexer", "activity", 296, INDEXER_URL, VAULT.toLowerCase(), "limit=30", `include:${ACCOUNT.toLowerCase()}`],
      ["heartbeat-proofs", 296, INDEXER_URL, "https://rpc.example", VAULT.toLowerCase(), "0x1", "hosted", 1, SETTINGS_HASH, SETTINGS_HASH, "0xfp", `include:${ACCOUNT.toLowerCase()}`],
      ["vault-activity-proofs", 296, INDEXER_URL, VAULT.toLowerCase(), SETTINGS_HASH, "0x1", "0xfp", `include:${ACCOUNT.toLowerCase()}`],
    ] as const;

    const populateAliceCache = () => {
      rememberSession(INDEXER_URL, activeSessionForWallet(aliceSession, ACCOUNT, nowMs));
      for (const key of sampleKeys) {
        queryClient.setQueryData(key, { ownerSecret: "private-verified-payload", sessionAddress: ACCOUNT });
      }
    };

    // 1. Sign-out / Sign out everywhere clears every gated prefix immediately (no stale data retained).
    populateAliceCache();
    expect(credentialsFor(INDEXER_URL, nowMs)).toBe("include");
    for (const key of sampleKeys) {
      expect(queryClient.getQueryData(key)).toBeDefined();
    }

    rememberSession(INDEXER_URL, undefined);
    await clearGatedQueries(queryClient);

    expect(credentialsFor(INDEXER_URL, nowMs)).toBe("omit");
    for (const key of sampleKeys) {
      expect(queryClient.getQueryData(key)).toBeUndefined();
    }
    expect(GATED_QUERY_KEYS.map((k) => k[0])).toEqual([
      "signed-reports",
      "owner-gated",
      "vault-indexer",
      "heartbeat-proofs",
      "vault-activity-proofs",
    ]);

    // 2. Wallet switch to OTHER_ACCOUNT drops credentials to omit and removes all Alice cached entries.
    populateAliceCache();
    rememberSession(INDEXER_URL, activeSessionForWallet(aliceSession, OTHER_ACCOUNT, nowMs));
    await clearGatedQueries(queryClient);

    expect(credentialsFor(INDEXER_URL, nowMs)).toBe("omit");
    for (const key of sampleKeys) {
      expect(queryClient.getQueryData(key)).toBeUndefined();
    }

    // 3. Component-level guard: Heartbeat, ProofPill, FarmhandReports/ReportEntry, and VaultActivityFeed
    //    suppress verified owner payloads whenever walletSession does not match payloadSessionAddress.
    const matchingSession: WalletSessionState = {
      status: "signed-in",
      address: ACCOUNT,
      expiresAt: aliceSession.expiresAt,
      csrfToken: aliceSession.csrfToken,
    };
    const signedOutSession: WalletSessionState = { status: "signed-out" };
    const switchedSession: WalletSessionState = { status: "other-account", address: ACCOUNT };

    const hbMatching = stripTags(
      renderToStaticMarkup(
        createElement(Heartbeat, {
          liveness: { status: "live", lastCheckAt: "1767000000", nextCheckAt: "1767003600" },
          report: PRIVATE_HOLD_PAYLOAD,
          proof: VERIFIED_OWNER_PROOF,
          expectedSettingsHash: SETTINGS_HASH,
          payloadSessionAddress: ACCOUNT,
          walletSession: matchingSession,
        }),
      ),
    );
    expect(hbMatching).toContain("x-owner-private-signal");
    expect(hbMatching).toContain("Matches your signed settings");

    for (const mismatched of [signedOutSession, switchedSession]) {
      const hbHidden = stripTags(
        renderToStaticMarkup(
          createElement(Heartbeat, {
            liveness: { status: "live", lastCheckAt: "1767000000", nextCheckAt: "1767003600" },
            report: PRIVATE_HOLD_PAYLOAD,
            proof: VERIFIED_OWNER_PROOF,
            expectedSettingsHash: SETTINGS_HASH,
            payloadSessionAddress: ACCOUNT,
            walletSession: mismatched,
          }),
        ),
      );
      expect(hbHidden).not.toContain("x-owner-private-signal");
      expect(hbHidden).not.toContain("Matches your signed settings");

      const pillHidden = stripTags(
        renderToStaticMarkup(
          createElement(ProofPill, {
            proof: VERIFIED_OWNER_PROOF,
            expectedSettingsHash: SETTINGS_HASH,
            reportSettingsHash: SETTINGS_HASH,
            payloadSessionAddress: ACCOUNT,
            walletSession: mismatched,
            defaultOpen: true,
          }),
        ),
      );
      expect(pillHidden).toContain("Checking signature…");
      expect(pillHidden).not.toContain("Verified in your browser");
      expect(pillHidden).not.toContain("Matches your signed settings");

      const row: ReportRow = {
        record: { ...WITHHELD_RECORD, payloadBase64: "e30=" },
        result: VERIFIED_DISPLAY_ROW_RESULT,
      };
      const entryHidden = stripTags(
        renderToStaticMarkup(
          createElement(ReportEntry, {
            row,
            rows: [row],
            state: SAMPLE_VAULT_STATE,
            config: hedera,
            onProof: noop,
            payloadSessionAddress: ACCOUNT,
            walletSession: mismatched,
          }),
        ),
      );
      expect(entryHidden).not.toContain("Farmhand held");
      expect(entryHidden).not.toContain("Verified by the Farmhand");
      expect(entryHidden).toContain("Updating report details for the current wallet session.");

      const reportsHidden = stripTags(
        renderToStaticMarkup(
          createElement(FarmhandReports, {
            query: {
              data: { rows: [row], offset: 0, nextOffset: null, sessionAddress: ACCOUNT },
              isPending: false,
              isError: false,
              isFetching: false,
              error: null,
              refetch: async () => ({}),
            } as unknown as Parameters<typeof FarmhandReports>[0]["query"],
            rows: [row],
            state: SAMPLE_VAULT_STATE,
            config: hedera,
            grant: 1n,
            changePage: noop,
            onProof: noop,
            payloadSessionAddress: ACCOUNT,
            walletSession: mismatched,
          }),
        ),
      );
      expect(reportsHidden).not.toContain("Farmhand held");
      expect(reportsHidden).toContain("Updating reports for current wallet session");
    }

    queryClient.clear();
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
        expectedSettingsHash: SETTINGS_HASH,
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
