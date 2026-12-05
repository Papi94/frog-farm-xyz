import { createElement } from "react";
import { getAddress } from "viem";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import adapterProposals from "../../../../../schemas/examples/indexer/proposals.v1/valid/adapter-enable.json";
import type { ProposalsPageProposal } from "@/lib/indexer/proposals";
import { IndexedProposalsList } from "./IndexedProposalsList";
import { EnabledAdaptersSection, type EnabledAdapterRow } from "@/components/EnabledAdapters";
import { baseConfig, getChainConfig } from "@/config/chains";
import { encodeSetAdapter } from "@/lib/vaultCalls";
import { InboxView } from "@/screens/InboxScreen";
import { AdapterRequestCard, type AdapterRequestCardProps } from "./AdapterRequestCard";
import { adapterConfirmMatches, adapterRiskLine } from "./adapterView";
import { adapterFixtureReview, FIXTURE_ADAPTER, FIXTURE_RISK, type FixtureOptions } from "./adapterRequest.fixtures";

const sepolia = getChainConfig(84532)!;
const noop = () => {};

function render(options: FixtureOptions = {}, props: Partial<AdapterRequestCardProps> = {}) {
  return renderToStaticMarkup(
    createElement(AdapterRequestCard, {
      config: sepolia,
      review: adapterFixtureReview(options),
      txState: { status: "idle" },
      txCancelled: false,
      onSign: noop,
      onDismiss: noop,
      ...props,
    }),
  );
}

/** The opening tag of the button whose text contains `label`, or undefined when there is none. */
function button(html: string, label: string): string | undefined {
  return [...html.matchAll(/<button[^>]*>.*?<\/button>/g)].map((m) => m[0]).find((b) => b.includes(label))?.match(/<button[^>]*>/)?.[0];
}

const SIGN = "Add adapter in your wallet";
const SHORT = "0x7e2d…8e62";

describe("adapter request card", () => {
  it("shows the headline, pairs, linked address, source link, checks and tier", () => {
    const html = render({ tier: "checks-passed" });
    expect(html).toContain("Your agent wants to add a new way to trade: trade USDC for WETH through a 0.05% Uniswap pool.");
    expect(html).toContain("USDC");
    expect(html).toContain("WETH");
    expect(html).toContain(`https://sepolia.basescan.org/address/${FIXTURE_ADAPTER}`);
    expect(html).toContain(`https://repo.sourcify.dev/contracts/full_match/84532/${getAddress(FIXTURE_ADAPTER)}/`);
    for (const label of ["Code matches", "Source is public", "Not a proxy", "No owner controls", "Has the swap function", "Trade test"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain("Heuristic");
    expect(html).toContain('data-check-id="trade-test" data-check-status="not-run"');
    expect(html).toContain("Not reviewed · checks passed");
    expect(html).toContain('data-adapter-tier="checks-passed"');
  });

  it("renders the reviewed tier without a typed confirmation", () => {
    const html = render({ tier: "reviewed" });
    expect(html).toContain("Reviewed by Frog Farm");
    expect(html).not.toContain("short address");
    expect(button(html, SIGN)).toBeDefined();
    expect(button(html, SIGN)).not.toContain("disabled");
  });

  it("gates an unreviewed adapter on the typed short address", () => {
    const empty = render({ tier: "checks-passed" });
    expect(empty).toContain(`Type the adapter&#x27;s short address ${SHORT} to add it`);
    expect(button(empty, SIGN)).toContain("disabled");
    expect(empty).toContain("Type the adapter&#x27;s short address above first.");
    expect(button(render({ tier: "checks-passed" }, { initialConfirmText: "0x7e2d…0000" }), SIGN)).toContain("disabled");
    expect(button(render({ tier: "checks-passed" }, { initialConfirmText: SHORT }), SIGN)).not.toContain("disabled");
    expect(button(render({ tier: "checks-passed" }, { initialConfirmText: "0x7E2D...8E62" }), SIGN)).not.toContain("disabled");
  });

  it("blocks without a sign button or a risk line", () => {
    const html = render({ tier: "blocked" });
    expect(html).toContain('data-adapter-tier="blocked"');
    expect(html).toContain("Frog Farm won&#x27;t add this adapter.");
    expect(html).toContain("Its code uses DELEGATECALL");
    expect(button(html, SIGN)).toBeUndefined();
    expect(html).not.toContain("data-adapter-risk-line");
    expect(html).not.toContain("short address");
    expect(button(html, "Dismiss")).toBeDefined();
    // The exact call is still visible in the fine print.
    expect(html).toContain("setAdapter(address,bool)");
  });

  it("treats checks that could not run as not passed", () => {
    const html = render({ tier: "incomplete" }, { onRetry: noop });
    expect(html).toContain("Checks not finished");
    expect(button(html, SIGN)).toBeUndefined();
    expect(button(html, "Run checks again")).toBeDefined();
  });

  it("suppresses unreviewed adapters on mainnet", () => {
    const html = renderToStaticMarkup(
      createElement(AdapterRequestCard, {
        config: baseConfig,
        review: adapterFixtureReview({ tier: "checks-passed", chainId: 8453, mainnetSuppressed: true }),
        txState: { status: "idle" },
        txCancelled: false,
        onSign: noop,
        onDismiss: noop,
      }),
    );
    expect(html).toContain("Testnet only.");
    expect(html).toContain(`Only adapters reviewed by Frog Farm can be added on ${baseConfig.name}.`);
    expect(button(html, SIGN)).toBeUndefined();
    expect(html).not.toContain("short address");
  });

  it("shows the risk line in numbers from the vault's settings", () => {
    expect(render({ tier: "checks-passed" })).toContain(
      "It can keep up to about 1% of every trade, at most 500 USDC in total. It can never withdraw.",
    );
    const noGrant = { ...FIXTURE_RISK, budgets: [], grantCount: 0 };
    expect(render({ tier: "checks-passed", risk: noGrant })).toContain(
      "It can keep up to about 1% of every trade. Its limits come with the permission you sign next. It can never withdraw.",
    );
    expect(adapterRiskLine({ ...FIXTURE_RISK, pairs: [{ ...FIXTURE_RISK.pairs[0]!, spreadBps: 75 }] })).toContain("about 0.75% of every trade");
    expect(adapterRiskLine({ ...noGrant, pairs: [{ ...FIXTURE_RISK.pairs[0]!, spreadBps: undefined, priceCheck: "not-set-up" }] })).toBe(
      "Its price limit and budget come with the permission you sign next. It can never withdraw.",
    );
    const off = render({ tier: "checks-passed", risk: { ...FIXTURE_RISK, pairs: [{ ...FIXTURE_RISK.pairs[0]!, spreadBps: undefined, priceCheck: "off" }] } });
    expect(off).toContain("No price floor on USDC to WETH.");
  });

  it("shows the exact setAdapter call in the fine print", () => {
    const html = render({ tier: "reviewed" });
    expect(html).toContain("Read the fine print · exact contract details");
    expect(html).toContain("setAdapter(address,bool)");
    expect(html).toContain(encodeSetAdapter(FIXTURE_ADAPTER, true));
  });

  it("needs the owner wallet before signing, and offers nothing when the adapter is already on", () => {
    const preview = render({ tier: "reviewed", mode: "connect-wallet", withTransaction: false });
    expect(button(preview, "Connect owner wallet")).toBeDefined();
    expect(button(preview, SIGN)).toBeUndefined();
    const on = render({ tier: "reviewed", alreadyEnabled: true });
    expect(on).toContain("Already on.");
    expect(button(on, SIGN)).toBeUndefined();
  });

  it("matches the typed short address loosely but exactly", () => {
    expect(adapterConfirmMatches(FIXTURE_ADAPTER, SHORT)).toBe(true);
    expect(adapterConfirmMatches(FIXTURE_ADAPTER, " 0x7e2d ... 8e62 ")).toBe(true);
    expect(adapterConfirmMatches(FIXTURE_ADAPTER, FIXTURE_ADAPTER)).toBe(false);
    expect(adapterConfirmMatches(FIXTURE_ADAPTER, "")).toBe(false);
  });

  it("renders inside the inbox view", () => {
    const html = renderToStaticMarkup(
      createElement(InboxView, {
        config: sepolia,
        canSign: true,
        fragmentInput: "",
        onFragmentSubmit: noop,
        loading: false,
        review: adapterFixtureReview({ tier: "reviewed" }),
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        onDismiss: noop,
        onUndoDismiss: noop,
      }),
    );
    expect(html).toContain('data-byo-state="adapter"');
    expect(html).toContain("Paste a different request link");
  });
});

describe("enabled adapters section", () => {
  const changed: EnabledAdapterRow = {
    adapter: {
      address: FIXTURE_ADAPTER, liveCodehash: `0x${"ab".repeat(32)}`, recordedCodehash: `0x${"cd".repeat(32)}`,
      watch: "adapter-changed", inManifest: false, configured: false, lastSet: { blockNumber: 41_200_130n, transactionHash: `0x${"12".repeat(32)}` },
    },
    tier: "blocked",
  };
  const reviewed: EnabledAdapterRow = {
    adapter: { address: "0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1", liveCodehash: `0x${"ef".repeat(32)}`, inManifest: true, configured: true },
    tier: "reviewed",
  };

  it("lists every enabled adapter with its tier, codehash and a disable button", () => {
    const html = renderToStaticMarkup(
      createElement(EnabledAdaptersSection, { config: sepolia, rows: [reviewed, changed], canDisable: true, onDisable: noop }),
    );
    expect(html).toContain("2 adapters on");
    expect(html).toContain("Reviewed by Frog Farm");
    expect(html).toContain(`0x${"ef".repeat(32)}`);
    expect(html).toContain("Code changed");
    expect(html).toContain("Adapter code changed.");
    expect(html).toContain(`0x${"cd".repeat(32)}`);
    expect(html.match(/Disable adapter/g)).toHaveLength(2);
    expect(button(html, "Disable adapter")).not.toContain("disabled");
  });

  it("never says no adapters are on when the scan is partial", () => {
    const partial = renderToStaticMarkup(
      createElement(EnabledAdaptersSection, { config: sepolia, rows: [], partial: true, canDisable: true, onDisable: noop }),
    );
    expect(partial).not.toContain("No adapters are on for this vault.");
    expect(partial).toContain("No adapters found in recent blocks. The scan is partial, so check again later.");
    const complete = renderToStaticMarkup(
      createElement(EnabledAdaptersSection, { config: sepolia, rows: [], partial: false, canDisable: true, onDisable: noop }),
    );
    expect(complete).toContain("No adapters are on for this vault.");
  });

  it("shows a failed row check with a retry, never a permanent Checking", () => {
    const failed: EnabledAdapterRow = { adapter: { ...changed.adapter, watch: "ok", recordedCodehash: undefined }, tier: undefined, checkFailed: true };
    const html = renderToStaticMarkup(
      createElement(EnabledAdaptersSection, { config: sepolia, rows: [failed], canDisable: true, onDisable: noop, onRetryChecks: noop }),
    );
    expect(html).toContain("Checks failed to load");
    expect(html).not.toContain(">Checking<");
    expect(button(html, "Retry checks")).toBeDefined();
  });

  it("omits the changed flag when the indexer does not report it, and disables the button for non-owners", () => {
    const html = renderToStaticMarkup(
      createElement(EnabledAdaptersSection, { config: sepolia, rows: [reviewed], canDisable: false, onDisable: noop }),
    );
    expect(html).not.toContain("Code changed");
    expect(html).toContain("1 adapter on");
    expect(button(html, "Disable adapter")).toContain("disabled");
  });
});

describe("requests list", () => {
  it("previews adapter proposals with the agent's purpose and the adapter-changed flag", () => {
    const hedera = getChainConfig(adapterProposals.chainId)!;
    const html = renderToStaticMarkup(
      createElement(IndexedProposalsList, {
        config: hedera,
        feed: {
          kind: "ready",
          vault: adapterProposals.vault as `0x${string}`,
          items: adapterProposals.items as unknown as ProposalsPageProposal[],
          stale: false,
          hasMore: false,
        },
        onOpenProposal: noop,
      }),
    );
    expect(html).toContain("New way to trade");
    expect(html).toContain("Your agent wants to add a new way to trade:");
    expect(html).toContain("Code changed");
    expect(html).toContain("Its checks will block it.");
  });
});
