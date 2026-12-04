import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import byoVectors from "../../../../../schemas/byo/vectors.json";
import manifest from "../../../public/agents/v1/manifest.json";
import heartbeatByoQuiet from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/byo-quiet.json";
import summaryByoStarting from "../../../../../schemas/examples/indexer/summary.v1/valid/byo-starting.json";
import type { VaultSummaryV1 } from "@/components/money";
import type { HoldPayloadV2 } from "@/components/plan";
import { getChainConfig } from "@/config/chains";
import { ByoError, decodeFragment, type GrantFields } from "@/lib/byo/bundle";
import { verifyPairingBundle, verifyProposalRequest } from "@/lib/byo/verify";
import { InboxView, type InboxReviewState } from "@/screens/InboxScreen";
import { PairAgentView, type PairReviewState } from "@/screens/PairAgentScreen";
import {
  ByoBadge,
  ByoCard,
  ByoPanel,
  describeBlockCode,
  describePriceBound,
  draftFromGrant,
  validateTightenDraft,
  type ByoAssetSummary,
} from "./index";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const WEB_SRC = path.join(REPO_ROOT, "apps/web/src");
const hederaConfig = getChainConfig(296)!;
const noop = () => {};

const pinned296 = manifest.chains["296"];

const SAMPLE_ASSETS: ByoAssetSummary = {
  input: { symbol: "tUSDC", decimals: pinned296.tokens.tUSDC.decimals },
  output: { symbol: "tWBTC", decimals: pinned296.tokens.tWBTC.decimals },
  adapter: { name: pinned296.adapters[0].name, address: pinned296.adapters[0].address },
};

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

function vectorCase(name: string) {
  const found = byoVectors.cases.find((entry) => entry.name === name);
  if (!found) throw new Error(`Missing BYO vector case: ${name}`);
  return found.vector;
}

function vectorHash(name: string): string {
  const vec = vectorCase(name);
  if (vec.link) return new URL(vec.link).hash;
  if (vec.bundleJSON) return "#" + Buffer.from(vec.bundleJSON, "utf8").toString("base64url");
  throw new Error(`Vector ${name} has neither link nor bundleJSON`);
}

describe("ByoBadge, ByoPanel, and ByoCard", () => {
  it("renders ByoBadge with Mechanic art and canonical non-Frog-Farm label", () => {
    const html = renderToStaticMarkup(createElement(ByoBadge, { showArt: true }));
    const text = stripTags(html);

    expect(text).toContain("Your own agent · Not run by Frog Farm");
    expect(html).toContain("/art/custom-agent-farmhand.webp");
  });

  it("renders ByoPanel with PlanPath, manifest networks, frogfarm-agent setup, no-liability notice, and vault-carried links", () => {
    const vault = byoVectors.vault as Address;
    const html = renderToStaticMarkup(createElement(ByoPanel, { vault, chainId: 296 }));
    const text = stripTags(html);

    expect(html).toContain("/art/custom-agent-farmhand.webp");
    expect(html).toContain('class="ff-plan-path"');
    expect(text).toContain("Your own agent · Not run by Frog Farm");
    expect(text).toContain("Bring your own agent");
    expect(text).toContain("Ready on Hedera testnet");
    expect(text).toContain("Hedera Testnet");
    expect(text).toContain("Base Sepolia");
    expect(text).toContain("Hedera Mainnet");
    expect(text).toContain("frogfarm-agent");
    expect(text).toContain("Frog Farm does not create, see, store, back up, or recover your agent's keys or wallets.");
    expect(html).toContain(`/agents/pair?vault=${vault}`);
    expect(html).toContain(`/inbox?vault=${vault}`);
    expect(html).toContain(`/permissions?vault=${vault}&amp;operator=custom`);
  });

  it("renders ByoCard reusing shared plan/* and money/* components from S0 BYO fixtures", () => {
    const summary = summaryByoStarting as unknown as VaultSummaryV1;
    const reportPayload = JSON.parse(
      Buffer.from((heartbeatByoQuiet.reports[0] as { payloadBase64: string }).payloadBase64, "base64").toString("utf8"),
    ) as HoldPayloadV2;

    const html = renderToStaticMarkup(
      createElement(ByoCard, {
        summary,
        latestReport: reportPayload,
        config: hederaConfig,
        estimatedFeeLabel: "0.06 HBAR",
      }),
    );
    const text = stripTags(html);

    expect(html).toContain("/art/custom-agent-farmhand.webp");
    expect(html).toContain("plan-story");
    expect(html).toContain("ff-plan-path");
    expect(html).toContain("ff-metric-tile");
    expect(html).toContain("ff-wallet-strip");
    expect(html.match(/class="ff-plan-path"/g)?.length).toBe(1);
    expect(text).toContain("Your own agent · Not run by Frog Farm");
    expect(text).toContain("Your own agent");
    expect(text).toContain("What can I do with my money right now?");
  });
});

describe("PairAgentView (driven by schemas/byo/vectors.json via lib/byo)", () => {
  const owner = "0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9" as Address;

  it("renders verified pairing fingerprint, typed limits, WalletPreview, Replace banner, and zero agent prose", async () => {
    const vec = vectorCase("pairing-with-initial-grant");
    const hash = new URL(vec.link!).hash;
    const verified = await verifyPairingBundle(decodeFragment(hash), byoVectors.chainId);
    const initialGrant = verified.initial!.payload.kind === "permit.grant" ? verified.initial!.payload.grant : undefined;
    expect(initialGrant).toBeDefined();

    const readyReview: PairReviewState = {
      kind: "ready",
      pairing: verified,
      risk: "Check carefully",
      transaction: {
        chainId: 296,
        account: owner,
        to: verified.pairing.vault,
        data: "0xac9650d8" as Hex,
        value: 0n,
      },
      proposedGrant: initialGrant!,
      effectiveGrant: initialGrant!,
      assets: SAMPLE_ASSETS,
      replacingGrantIds: [7n],
      activePlanLabel: "Weathervane",
      nowSeconds: verified.pairing.issuedAt,
    };

    const html = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: readyReview,
        estimatedFeeLabel: "0.47 HBAR",
        gasFeeEstimateLabel: "0.05 HBAR",
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "2.5",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
        defaultShowGas: true,
      }),
    );
    const text = stripTags(html);

    // 4-word fingerprint + suffix from lib/byo
    expect(text).toContain(verified.fingerprint.display);
    for (const word of verified.fingerprint.words) {
      expect(text).toContain(word);
    }

    // Typed fields + shared primitives
    expect(html).toContain("ff-plan-path");
    expect(html).toContain("ff-metric-tile");
    expect(html).toContain("ff-wallet-card");
    expect(text).toContain("Your own agent · Not run by Frog Farm");
    expect(text).toContain("tUSDC to tWBTC");
    expect(text).toContain("10 tUSDC");
    expect(text).toContain("30 tUSDC");
    expect(text).toContain("2 trades per 6 hours");
    expect(text).toContain("Before MetaMask opens");
    expect(text).toContain("about 0.47 HBAR");
    expect(text).toContain("Replace Weathervane with your own agent.");
    expect(text).toContain("Replace plan and sign");
    expect(text).toContain("Send gas to your agent");

    // Zero agent prose anywhere (even though the vector JSON carries agentName & planNote)
    if (verified.finePrint.agentName) {
      expect(text).not.toContain(verified.finePrint.agentName);
    }
    if (verified.finePrint.planNote) {
      expect(text).not.toContain(verified.finePrint.planNote);
    }
  });

  it("shows 'This link was changed.' with no sign button when a pairing link is altered", async () => {
    const hash = vectorHash("pairing-altered-operator");
    let code: string | undefined;
    try {
      await verifyPairingBundle(decodeFragment(hash), byoVectors.chainId);
    } catch (err) {
      if (err instanceof ByoError) code = err.code;
    }
    expect(code).toBe("signer-mismatch");

    const html = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: { kind: "blocked", code: "signer-mismatch" },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "2.5",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    const text = stripTags(html);

    expect(html).toContain('data-byo-state="tampered"');
    expect(text).toContain("This link was changed.");
    expect(text).toContain("Frog Farm will not build this.");
    expect(text).not.toContain("Sign with owner wallet");
    expect(text).not.toContain("Replace plan and sign");
  });

  it("shows 'Frog Farm will not build this.' with no sign button on a Blocked pairing", () => {
    const html = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: "#blocked",
        onFragmentSubmit: noop,
        loading: false,
        review: { kind: "blocked", code: "adapter-not-reviewed" },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "2.5",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    const text = stripTags(html);

    expect(html).toContain('data-byo-state="blocked"');
    expect(text).toContain("Blocked");
    expect(text).toContain("Frog Farm will not build this.");
    expect(text).not.toContain("Sign with owner wallet");
  });

  it("enforces strictly downward-only limit tightening", () => {
    const now = 1_796_400_000n;
    const proposed: GrantFields = {
      adapter: pinned296.adapters[0].address as Address,
      tokenIn: pinned296.tokens.tUSDC.address as Address,
      tokenOut: pinned296.tokens.tWBTC.address as Address,
      maxAmountPerTrade: 10_000_000n,
      totalBudget: 30_000_000n,
      expiry: now + 3n * 86_400n,
      maxExecutionsPerWindow: 2,
      windowSeconds: 21_600,
      routeHashes: ["0x0000000000000000000000000000000000000000000000000000000000000001"],
    };

    const base = draftFromGrant(proposed, 6, now);
    expect(validateTightenDraft(proposed, base, 6, now)).toEqual({ ok: true, changed: false, limits: undefined, errors: {} });

    const tighter = validateTightenDraft(
      proposed,
      {
        ...base,
        maxAmountPerTrade: "5",
        totalBudget: "20",
        maxExecutionsPerWindow: "1",
        windowHours: "12",
        expiryUnix: (now + 86_400n).toString(),
      },
      6,
      now,
    );
    expect(tighter.ok).toBe(true);
    expect(tighter.changed).toBe(true);
    expect(tighter.limits).toEqual({
      maxAmountPerTrade: 5_000_000n,
      totalBudget: 20_000_000n,
      maxExecutionsPerWindow: 1,
      windowSeconds: 43_200,
      expiry: now + 86_400n,
    });

    const widened = validateTightenDraft(
      proposed,
      {
        ...base,
        maxAmountPerTrade: "12",
        totalBudget: "40",
        maxExecutionsPerWindow: "3",
        windowHours: "2",
        expiryUnix: (now + 5n * 86_400n).toString(),
      },
      6,
      now,
    );
    expect(widened.ok).toBe(false);
    expect(widened.errors.maxAmountPerTrade).toBeDefined();
    expect(widened.errors.totalBudget).toBeDefined();
    expect(widened.errors.maxExecutionsPerWindow).toBeDefined();
    expect(widened.errors.windowHours).toBeDefined();
    expect(widened.errors.expiryUnix).toBeDefined();
  });
});

describe("InboxView (driven by schemas/byo/vectors.json via lib/byo)", () => {
  const owner = "0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9" as Address;

  it("renders permit.change with Review and sign, Tighten and sign, Dismiss, and stateChanged warning requiring confirmation", async () => {
    const vec = vectorCase("proposal-permit-change-by-reporter");
    const hash = new URL(vec.link!).hash;
    const verified = await verifyProposalRequest(decodeFragment(hash), byoVectors.chainId);
    const grant = verified.payload.kind === "permit.change" ? verified.payload.grant : undefined;
    expect(grant).toBeDefined();

    const readyState: InboxReviewState = {
      kind: "ready",
      verified,
      risk: "Check carefully",
      stateChanged: true,
      blockNumber: verified.proposal.basedOnBlock + 12n,
      transaction: {
        chainId: 296,
        account: owner,
        to: verified.proposal.vault,
        data: "0xac9650d8" as Hex,
        value: 0n,
      },
      effectiveGrant: grant,
      assets: SAMPLE_ASSETS,
      nowSeconds: verified.proposal.issuedAt,
    };

    const html = renderToStaticMarkup(
      createElement(InboxView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: readyState,
        estimatedFeeLabel: "0.52 HBAR",
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        onDismiss: noop,
        onUndoDismiss: noop,
        defaultTightenOpen: true,
      }),
    );
    const text = stripTags(html);

    expect(html).toContain('data-state-changed="true"');
    expect(text).toContain("Your own agent · Not run by Frog Farm");
    expect(text).toContain("The vault changed since your agent asked.");
    expect(text).toContain("I checked the latest vault state at block");
    expect(text).toContain("Review and sign");
    expect(text).toContain("Tighten and sign");
    expect(text).toContain("Dismiss");
    expect(text).toContain("Before MetaMask opens");
    expect(text).toContain("about 0.52 HBAR");
    expect(text).toContain("authorized agent reporter");

    // Review and sign button is disabled until stateChanged checkbox is checked.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*<svg[\s\S]*?Review and sign/);
  });

  it("renders permit.revoke with typed catalog reason and zero grant # jargon", async () => {
    const vec = vectorCase("proposal-permit-revoke-reason");
    const hash = new URL(vec.link!).hash;
    const verified = await verifyProposalRequest(decodeFragment(hash), byoVectors.chainId);

    const html = renderToStaticMarkup(
      createElement(InboxView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: {
          kind: "ready",
          verified,
          risk: "Routine",
          stateChanged: false,
          blockNumber: verified.proposal.basedOnBlock,
          transaction: {
            chainId: 296,
            account: owner,
            to: verified.proposal.vault,
            data: "0x12345678" as Hex,
            value: 0n,
          },
          nowSeconds: verified.proposal.issuedAt,
        },
        estimatedFeeLabel: "0.06 HBAR",
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        onDismiss: noop,
        onUndoDismiss: noop,
      }),
    );
    const text = stripTags(html);

    expect(text).toContain("Stop trading");
    expect(text).toContain("Routine");
    expect(text).toContain("Review and sign");
    expect(text).toContain("Dismiss");
    expect(text).not.toMatch(/grant\s*#/i);
  });

  it("renders 'This link was changed.' on tampered proposal and 'Frog Farm will not build this.' on Blocked proposal with no sign button", async () => {
    const hash = vectorHash("proposal-payload-hash-mismatch");
    let code: string | undefined;
    try {
      await verifyProposalRequest(decodeFragment(hash), byoVectors.chainId);
    } catch (err) {
      if (err instanceof ByoError) code = err.code;
    }
    expect(code).toBe("payload-hash-mismatch");

    const tamperedHtml = renderToStaticMarkup(
      createElement(InboxView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: { kind: "blocked", code: "payload-hash-mismatch" },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        onDismiss: noop,
        onUndoDismiss: noop,
      }),
    );
    const tamperedText = stripTags(tamperedHtml);
    expect(tamperedText).toContain("This link was changed.");
    expect(tamperedText).toContain("Frog Farm will not build this.");
    expect(tamperedText).not.toContain("Review and sign");
    expect(tamperedText).not.toContain("Tighten and sign");

    const blockedHtml = renderToStaticMarkup(
      createElement(InboxView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: "#blocked",
        onFragmentSubmit: noop,
        loading: false,
        review: { kind: "blocked", code: "reporter-not-authorized" },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        onDismiss: noop,
        onUndoDismiss: noop,
      }),
    );
    const blockedText = stripTags(blockedHtml);
    expect(blockedText).toContain("Blocked");
    expect(blockedText).toContain("Frog Farm will not build this.");
    expect(blockedText).not.toContain("Review and sign");
    expect(blockedText).not.toContain("Tighten and sign");
  });

  it("renders BYO proposal priceBound (unbounded testnet warning, guard-twap, vault-floor) and mainnet unbounded-price block honestly", async () => {
    const owner = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9" as Address;
    const proposalHash = vectorHash("proposal-permit-change-by-reporter");
    const pairingHash = vectorHash("pairing-with-initial-grant");
    const verified = await verifyProposalRequest(decodeFragment(proposalHash), byoVectors.chainId);
    const verifiedPairing = await verifyPairingBundle(decodeFragment(pairingHash), byoVectors.chainId);
    const grant = (verified.payload as { grant: GrantFields }).grant;

    expect(describeBlockCode("unbounded-price").heading).toBe("No on-chain price bound on mainnet.");
    expect(describeBlockCode("unbounded-price").detail).toContain("Blocked on mainnet");
    expect(describePriceBound("vault-floor").label).toBe("Chainlink checked");
    expect(describePriceBound("guard-twap").label).toBe("Guarded TWAP");
    expect(describePriceBound("unbounded")).toMatchObject({
      label: "No on-chain price bound",
      kind: "warning",
    });

    // Blocked on mainnet with code "unbounded-price"
    const mainnetBlockedHtml = renderToStaticMarkup(
      createElement(InboxView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: "#unbounded",
        onFragmentSubmit: noop,
        loading: false,
        review: { kind: "blocked", code: "unbounded-price" },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        onDismiss: noop,
        onUndoDismiss: noop,
      }),
    );
    expect(stripTags(mainnetBlockedHtml)).toContain("No on-chain price bound on mainnet.");
    expect(stripTags(mainnetBlockedHtml)).toContain("Blocked on mainnet");

    // Ready on testnet with priceBound: "unbounded" -> Dangerous + honest warning (NOT "Chainlink checked")
    const unboundedInboxHtml = renderToStaticMarkup(
      createElement(InboxView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: proposalHash,
        onFragmentSubmit: noop,
        loading: false,
        review: {
          kind: "ready",
          verified,
          risk: "Dangerous",
          priceBound: "unbounded",
          stateChanged: false,
          blockNumber: 43_922_310n,
          transaction: {
            chainId: 296,
            account: owner,
            to: verified.proposal.vault,
            data: "0x1234",
            value: 0n,
          },
          effectiveGrant: grant,
          assets: SAMPLE_ASSETS,
          nowSeconds: 1_767_000_000n,
        },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        onDismiss: noop,
        onUndoDismiss: noop,
      }),
    );
    const unboundedInboxText = stripTags(unboundedInboxHtml);
    expect(unboundedInboxText).toContain("No on-chain price bound");
    expect(unboundedInboxText).toContain("Testnet only");
    expect(unboundedInboxText).not.toContain("Chainlink checked");

    // Ready with priceBound: "guard-twap" in PairAgentView -> "Guarded TWAP" (NOT "Chainlink checked")
    const guardedPairHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: pairingHash,
        onFragmentSubmit: noop,
        loading: false,
        review: {
          kind: "ready",
          pairing: verifiedPairing,
          risk: "Check carefully",
          priceBound: "guard-twap",
          transaction: {
            chainId: 296,
            account: owner,
            to: verifiedPairing.pairing.vault,
            data: "0x1234",
            value: 0n,
          },
          proposedGrant: grant,
          effectiveGrant: grant,
          assets: SAMPLE_ASSETS,
          replacingGrantIds: [],
          nowSeconds: 1_767_000_000n,
        },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "2.5",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    const guardedPairText = stripTags(guardedPairHtml);
    expect(guardedPairText).toContain("Guarded TWAP");
    expect(guardedPairText).not.toContain("Chainlink checked");
  });
});

describe("U5 copy rules, CSS token purity, and lib/byo delegation guardrails", () => {
  const byoTsxFiles = [
    "components/byo/ByoBadge.tsx",
    "components/byo/ByoCard.tsx",
    "components/byo/ByoPanel.tsx",
    "components/byo/TightenLimitsForm.tsx",
    "screens/PairAgentScreen.tsx",
    "screens/InboxScreen.tsx",
    "app/(app)/agents/pair/page.tsx",
    "app/(app)/inbox/page.tsx",
  ];

  const proseRules: ReadonlyArray<readonly [string, RegExp]> = [
    ["parentheses", /[()]/],
    ["em or en dash", /[—–]/],
    ["safety claim", /\bsafe(?:ly)?\b/i],
    ["recommendation", /\brecommended\b/i],
    ["APY", /\bAPY\b/i],
    ["hype", /\b(?:guaranteed|risk[-\s]+free|AI-powered)\b/i],
    ["AI mention", /\bAI\b/],
  ];
  const actionJargon = /\b(?:switch\s+to\b|grant\s*#|hire another farmhand\b|resumeNonce\b)/i;
  const codeAttribute =
    /^(?:className|style|id|key|ref|href|src|srcSet|media|d|transform|patternTransform|viewBox|clipPath|fill|stroke|htmlFor|role|data-.+|aria-(?:controls|describedby|labelledby))$/;

  it("satisfies every Q1 copy rule across all BYO TSX files", () => {
    const failures: string[] = [];

    for (const rel of byoTsxFiles) {
      const source = readFileSync(path.join(WEB_SRC, rel), "utf8");
      const parsed = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

      const visit = (node: ts.Node, inAction = false) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
        if (ts.isJsxElement(node)) {
          const tag = node.openingElement.tagName.getText(parsed);
          inAction ||= /^(?:button|a|Link)$/.test(tag);
        }
        if (ts.isJsxAttribute(node)) {
          const attrName = node.name.getText(parsed);
          if (codeAttribute.test(attrName)) return;
          if (/^on[A-Z]/.test(attrName)) inAction = false;
        }
        if (ts.isTemplateExpression(node)) {
          const text = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join("…").trim();
          for (const [label, pattern] of proseRules) {
            if (pattern.test(text)) failures.push(`${rel} [${label}] ${text}`);
          }
          if (inAction && actionJargon.test(text)) failures.push(`${rel} [action jargon] ${text}`);
        } else if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) {
          const parent = node.parent;
          const isCodeId =
            ("name" in parent && parent.name === node) ||
            (ts.isCaseClause(parent) && parent.expression === node) ||
            (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) ||
            (ts.isBinaryExpression(parent) && /^(?:===?|!==?)$/.test(parent.operatorToken.getText(parsed)));
          if (!isCodeId) {
            const text = node.text.replace(/\s+/g, " ").trim();
            if (text) {
              for (const [label, pattern] of proseRules) {
                if (pattern.test(text)) failures.push(`${rel} [${label}] ${text}`);
              }
              if (inAction && actionJargon.test(text)) failures.push(`${rel} [action jargon] ${text}`);
            }
          }
        }
        ts.forEachChild(node, (child) => visit(child, inAction));
      };

      visit(parsed);
    }

    expect(failures, failures.join("\n")).toEqual([]);
  });

  it("keeps the added .byo-* CSS section in game.css built strictly from existing CSS variables", () => {
    const css = readFileSync(path.join(WEB_SRC, "styles/game.css"), "utf8");
    const marker = "BYO Agent Components & Screens (.byo-*)";
    const start = css.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const added = css.slice(start);

    expect(added).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(added).not.toMatch(/\brgba?\s*\(/i);
    expect(added).not.toMatch(/\bbox-shadow\s*:/i);
  });

  it("delegates all bundle decoding and signature verification exclusively to lib/byo", () => {
    for (const rel of ["screens/PairAgentScreen.tsx", "screens/InboxScreen.tsx"]) {
      const source = readFileSync(path.join(WEB_SRC, rel), "utf8");
      expect(source, rel).not.toMatch(/\batob\s*\(/);
      expect(source, rel).not.toMatch(/\bJSON\.parse\s*\(/);
      expect(source, rel).not.toMatch(/\brecoverAddress\b|\bhashTypedData\b/);
    }
  });
});
