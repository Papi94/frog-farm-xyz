import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import sampleProposalsAll from "../../../../../schemas/examples/indexer/proposals.v1/valid/every-status.json";
import { AgentsSubnav } from "@/components/AgentsSubnav";
import { AgentsRequestsBadge } from "@/components/AppShell";
import { getChainConfig } from "@/config/chains";
import type { ProposalsPage, RequestsBadgeSummary } from "@/lib/indexer/proposals";
import { InboxView } from "@/screens/InboxScreen";
import type { InboxFeedState } from "./IndexedProposalsList";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const WEB_SRC = path.join(REPO_ROOT, "apps/web/src");
const hederaConfig = getChainConfig(296)!;
const allPage = sampleProposalsAll as unknown as ProposalsPage;
const vault = allPage.vault as Address;
const owner = "0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9" as Address;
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

describe("AppShell AgentsRequestsBadge and AgentsSubnav", () => {
  it("renders nothing when there are no pending or gated requests", () => {
    const html = renderToStaticMarkup(
      createElement(AgentsRequestsBadge, {
        summary: { kind: "none" },
        inboxHref: `/inbox?vault=${vault}`,
      }),
    );
    expect(html).toBe("");
  });

  it("renders the pending Requests count on the Agents nav and AgentsSubnav", () => {
    const countSummary: RequestsBadgeSummary = {
      kind: "count",
      count: 3,
      truncated: false,
      label: "3",
      byChain: [{ chainId: 296, chainName: "Hedera testnet", count: 3, vault }],
    };

    const badgeHtml = renderToStaticMarkup(
      createElement(AgentsRequestsBadge, {
        summary: countSummary,
        inboxHref: `/inbox?vault=${vault}`,
      }),
    );
    const badgeText = stripTags(badgeHtml);
    expect(badgeHtml).toContain('data-requests-badge="count"');
    expect(badgeHtml).toContain(`/inbox?vault=${vault}`);
    expect(badgeText).toContain("Requests");
    expect(badgeText).toContain("3");

    const subnavHtml = renderToStaticMarkup(
      createElement(AgentsSubnav, {
        active: "hub",
        vault,
        requestsBadge: countSummary,
      }),
    );
    expect(subnavHtml).toContain('data-subnav-requests="count"');
    expect(stripTags(subnavHtml)).toBe("Overview Set up Requests 3 Ready-made");
    expect(stripTags(subnavHtml)).not.toContain("Pair an agent");
  });

  it("renders neutral 'Sign in to see requests' with zero fake count when proposals are gated (401/403)", () => {
    const gatedSummary: RequestsBadgeSummary = {
      kind: "sign-in-required",
      reason: "sign-in-required",
      label: "Sign in to see requests",
      gatedVaults: [{ chainId: 296, chainName: "Hedera testnet", vault }],
    };

    const buttonHtml = renderToStaticMarkup(
      createElement(AgentsRequestsBadge, {
        summary: gatedSummary,
        inboxHref: `/inbox?vault=${vault}`,
        canPromptSignIn: true,
        onOpenSignIn: noop,
      }),
    );
    const buttonText = stripTags(buttonHtml);
    expect(buttonHtml).toContain("<button");
    expect(buttonHtml).toContain('data-requests-badge="gated"');
    expect(buttonText).toBe("Sign in to see requests");
    expect(buttonText).not.toMatch(/\d/);

    const linkHtml = renderToStaticMarkup(
      createElement(AgentsRequestsBadge, {
        summary: { ...gatedSummary, reason: "not-vault-owner" },
        inboxHref: `/inbox?vault=${vault}`,
        canPromptSignIn: false,
      }),
    );
    expect(linkHtml).toContain("<a ");
    expect(stripTags(linkHtml)).toBe("Sign in to see requests");
    expect(stripTags(linkHtml)).not.toMatch(/\d/);

    const subnavHtml = renderToStaticMarkup(
      createElement(AgentsSubnav, {
        active: "inbox",
        vault,
        requestsBadge: gatedSummary,
      }),
    );
    expect(subnavHtml).toContain('data-subnav-requests="gated"');
    expect(stripTags(subnavHtml)).toBe("Overview Set up Requests Sign in Ready-made");
    expect(stripTags(subnavHtml)).not.toMatch(/Requests \d/);
  });
});

describe("InboxView indexer-backed list and states", () => {
  const baseProps = {
    config: hederaConfig,
    account: owner,
    canSign: true,
    fragmentInput: "",
    onFragmentSubmit: noop,
    loading: false,
    review: { kind: "empty" as const },
    txState: { status: "idle" as const },
    txCancelled: false,
    onApplyTightening: noop,
    onSign: noop,
    onDismiss: noop,
    onUndoDismiss: noop,
    onOpenIndexedProposal: noop,
    onRefreshFeed: noop,
    onOpenSignIn: noop,
  };

  it("orders pending first, then executed, superseded, and expired, with plain status copy and advisory disclaimer", () => {
    const feed: InboxFeedState = {
      kind: "ready",
      vault,
      items: allPage.items,
      stale: false,
      indexedBlock: 43920450,
      hasMore: false,
    };

    const html = renderToStaticMarkup(
      createElement(InboxView, {
        ...baseProps,
        inboxFeed: feed,
        selectedVault: vault,
      }),
    );
    const text = stripTags(html);

    const idxPending = html.indexOf('data-proposal-status="pending"');
    const idxExecuted = html.indexOf('data-proposal-status="executed"');
    const idxSuperseded = html.indexOf('data-proposal-status="superseded"');
    const idxExpired = html.indexOf('data-proposal-status="expired"');

    expect(idxPending).toBeGreaterThan(-1);
    expect(idxExecuted).toBeGreaterThan(idxPending);
    expect(idxSuperseded).toBeGreaterThan(idxExecuted);
    expect(idxExpired).toBeGreaterThan(idxSuperseded);

    expect(text).toContain("Advisory list from the indexer.");
    expect(text).toContain("Waiting for your review.");
    expect(text).toContain("An indexed on-chain vault change matched this request");
    expect(text).toContain("A newer request of the same kind from this agent replaced this one");
    expect(text).toContain("Its deadline passed before it ran.");
    expect(text).toContain("Review request");
    expect(text).toContain("Inspect request");
    expect(text).toContain("View transaction");
    expect(text).toContain("1 pending");
  });

  it("renders loading, empty, error, and stale states cleanly", () => {
    const loadingHtml = renderToStaticMarkup(
      createElement(InboxView, { ...baseProps, inboxFeed: { kind: "loading" } }),
    );
    expect(loadingHtml).toContain('data-inbox-feed="loading"');
    expect(stripTags(loadingHtml)).toContain("Loading agent requests from the indexer");

    const emptyHtml = renderToStaticMarkup(
      createElement(InboxView, {
        ...baseProps,
        inboxFeed: { kind: "ready", vault, items: [], stale: false, indexedBlock: 43920450, hasMore: false },
      }),
    );
    expect(emptyHtml).toContain('data-inbox-feed="empty"');
    expect(stripTags(emptyHtml)).toContain("No agent requests yet");

    const errorHtml = renderToStaticMarkup(
      createElement(InboxView, {
        ...baseProps,
        inboxFeed: { kind: "error", message: "The indexer did not answer in time." },
      }),
    );
    expect(errorHtml).toContain('data-inbox-feed="error"');
    expect(stripTags(errorHtml)).toContain("Could not load agent requests from the indexer.");
    expect(stripTags(errorHtml)).toContain("Try again");

    const staleHtml = renderToStaticMarkup(
      createElement(InboxView, {
        ...baseProps,
        inboxFeed: {
          kind: "ready",
          vault,
          items: allPage.items,
          stale: true,
          staleReason: "Network offline.",
          indexedBlock: 43920450,
          hasMore: false,
        },
      }),
    );
    expect(staleHtml).toContain('data-inbox-feed="stale"');
    expect(staleHtml).toContain('data-inbox-stale="true"');
    expect(stripTags(staleHtml)).toContain("List may be stale.");
    expect(stripTags(staleHtml)).toContain("Refresh now");
    expect(stripTags(staleHtml)).toContain("Review request");
  });

  it("renders gated sign-in-required states without fake counts across signed-out, preview, other-account, and non-owner sessions", () => {
    const signedOutHtml = renderToStaticMarkup(
      createElement(InboxView, {
        ...baseProps,
        inboxFeed: { kind: "sign-in-required", reason: "sign-in-required", message: "Sign in to see requests." },
        walletSession: { status: "signed-out" },
      }),
    );
    const signedOutText = stripTags(signedOutHtml);
    expect(signedOutHtml).toContain('data-inbox-feed="gated"');
    expect(signedOutText).toContain("Sign in to see requests");
    expect(signedOutText).toContain("It is not a transaction and moves no funds.");
    expect(signedOutText).toContain("Sign in");
    expect(signedOutText).not.toContain("0 pending");

    const previewHtml = renderToStaticMarkup(
      createElement(InboxView, {
        ...baseProps,
        inboxFeed: { kind: "sign-in-required", reason: "sign-in-required", message: "Sign in to see requests." },
        walletSession: { status: "unavailable", reason: "cross-site" },
      }),
    );
    const previewText = stripTags(previewHtml);
    expect(previewText).toContain("Sign in to see requests");
    expect(previewText).toContain("frogfarm.xyz");
    expect(previewHtml).not.toContain(">Sign in</button>");

    const otherAccountHtml = renderToStaticMarkup(
      createElement(InboxView, {
        ...baseProps,
        inboxFeed: { kind: "sign-in-required", reason: "not-vault-owner", message: "Not vault owner." },
        walletSession: { status: "other-account", address: "0x1111111111111111111111111111111111111111" },
      }),
    );
    expect(stripTags(otherAccountHtml)).toContain("Switch sign-in");

    const nonOwnerHtml = renderToStaticMarkup(
      createElement(InboxView, {
        ...baseProps,
        inboxFeed: { kind: "sign-in-required", reason: "not-vault-owner", message: "Not vault owner." },
        walletSession: {
          status: "signed-in",
          address: owner,
          expiresAt: "2999-01-01T00:00:00Z",
          csrfToken: "a".repeat(32),
        },
      }),
    );
    expect(stripTags(nonOwnerHtml)).toContain("Only the vault owner wallet can view requests");
    expect(nonOwnerHtml).not.toContain("Switch sign-in");
  });

  it("keeps requests-inbox.css strictly token-only with zero hex or rgb colors", () => {
    const css = readFileSync(path.join(WEB_SRC, "styles/requests-inbox.css"), "utf8");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\s*\(/i);
  });
});
