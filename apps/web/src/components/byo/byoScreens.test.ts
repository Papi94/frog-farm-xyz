import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { ContractFunctionZeroDataError, type Address, type Hex, type PublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import byoVectors from "../../../../../schemas/byo/vectors.json";
import manifest from "../../../public/agents/v1/manifest.json";
import heartbeatByoQuiet from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/byo-quiet.json";
import summaryByoStarting from "../../../../../schemas/examples/indexer/summary.v1/valid/byo-starting.json";
import type { VaultSummaryV1 } from "@/components/money";
import type { HoldPayloadV2 } from "@/components/plan";
import { baseConfig, getChainConfig } from "@/config/chains";
import { ByoError, decodeFragment, type GrantFields } from "@/lib/byo/bundle";
import type { BlockCode } from "@/lib/byo/risk";
import { verifyPairingBundle, verifyProposalRequest } from "@/lib/byo/verify";
import { ORACLE_CHECK_REQUIRED_TEXT } from "@/lib/priceCheck";
import { InboxView, type InboxReviewState } from "@/screens/InboxScreen";
import {
  MAX_PREVIEW_GRANT_SCAN,
  PairAgentView,
  readVaultHasRunningPlan,
  type PairReviewState,
} from "@/screens/PairAgentScreen";
import {
  ByoBadge,
  ByoCard,
  ByoPanel,
  OPENCODE_HEADLESS_COMMAND,
  OPENCODE_START_COMMAND,
  PAIR_FRAGMENT_SESSION_KEY,
  buildByoSetupSnippets,
  checkPreSignPairingDrift,
  checkPreSignProposalDrift,
  clearByoFragment,
  describeBlockCode,
  describeOperatorGasBalance,
  describePriceBound,
  draftFromGrant,
  formatByoBuildCommand,
  formatReplacedPlanSentence,
  readInitialByoFragment,
  resolveScopedValue,
  saveByoFragment,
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

  it("renders simplified ByoPanel with 3 steps, prefilled prompt, GitHub REPO_URL links, manual setup disclosure, and live signed status", () => {
    const vault = byoVectors.vault as Address;
    const html = renderToStaticMarkup(createElement(ByoPanel, { vault, chainId: 296 }));
    const text = stripTags(html);

    expect(html).toContain("/art/custom-agent-farmhand.webp");
    expect(html).not.toContain("ff-metric-grid--2");
    expect(html).not.toContain("money-tile-head");
    expect(text).toContain("Your own agent · Not run by Frog Farm");
    expect(text).toContain("Bring your own agent");
    expect(text).toContain("Live on Hedera testnet");
    expect(text).toContain("Live on Hedera testnet and Base Sepolia. Your agent trades only inside the limits you sign.");
    expect(text).not.toContain("Live trading opens with the signed release.");
    expect(text).toContain("STEP 1 · PASTE ONE PROMPT");
    expect(html).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*>Claude Code<\/button>/);
    expect(html).toMatch(/role="tab"[^>]*aria-selected="false"[^>]*>OpenCode<\/button>/);
    expect(html).toMatch(/role="tab"[^>]*aria-selected="false"[^>]*>Other<\/button>/);
    expect(text).toContain(
      `Read https://frogfarm.xyz/agents/v1/0.1.0/SKILL.md and set up a Frog Farm agent for my vault ${vault} on Hedera testnet.`,
    );
    expect(html).toContain('href="/agents/v1/0.1.0/SKILL.md"');
    expect(html).toContain('href="https://github.com/Papi94/frog-farm-xyz/blob/main/apps/web/public/agents/v1/0.1.0/SKILL.md"');
    expect(html).toContain('href="https://github.com/Papi94/frog-farm-xyz/blob/main/examples/byo-agents/README.md"');
    expect(html).toContain('href="https://github.com/Papi94/frog-farm-xyz/tree/main/examples/byo-agents/claude-code"');
    expect(html).toContain('href="https://github.com/Papi94/frog-farm-xyz/tree/main/examples/byo-agents/opencode"');
    // Liability notice lives once at pairing, not duplicated inside ByoPanel
    expect(text).not.toContain("Frog Farm does not create, see, store, back up, or recover your agent's keys or wallets.");
    expect(html).toContain(`/agents/templates?vault=${vault}`);
    expect(html).toContain(`/inbox?vault=${vault}`);
    expect(html).toContain(`/permissions?vault=${vault}&amp;operator=custom`);

    // OpenCode commands inside the Manual setup disclosure stay locked to examples/byo-agents/README.md
    const byoReadme = readFileSync(path.join(REPO_ROOT, "examples/byo-agents/README.md"), "utf8");
    const openCodeSection = byoReadme.split("## Quickstart: OpenCode")[1]?.split("## Quickstart: Claude Code")[0] ?? "";
    const startCmdMatch = openCodeSection.match(/```sh\s*\n\s*(opencode [^\n]+)\n/);
    const headlessCmdMatch = openCodeSection.match(/use `(opencode run [^`]+)`/);
    expect(startCmdMatch?.[1]?.trim()).toBe(OPENCODE_START_COMMAND);
    expect(headlessCmdMatch?.[1]?.trim()).toBe(OPENCODE_HEADLESS_COMMAND);
    expect(text).toContain(startCmdMatch![1].trim());
    expect(text).toContain(headlessCmdMatch![1].trim());
  });

  it("shows the signed release key fingerprint from the real manifest and prints signed in the fine print", () => {
    expect(manifest.signatureStatus).toBe("signed");
    const fingerprint = manifest.releaseKey.fingerprint;
    expect(fingerprint).toMatch(/^SHA256:\S+$/);

    const html = renderToStaticMarkup(createElement(ByoPanel, { chainId: 296 }));
    const text = stripTags(html);

    expect(html).toContain('data-byo-release-key="signed"');
    expect(html).toContain(`<code class="mono break">${fingerprint}</code>`);
    expect(text).toContain(`Release key: ${fingerprint} . Your agent will ask you to check it matches.`);
    expect(text).toContain("Copy key");
    expect(text).toContain(`Manifest v${manifest.releaseVersion} · signed · Testnet only`);
    expect(text).not.toContain("practice only");

    // The BYO doc states the same fingerprint the manifest pins, with the instruction to compare.
    const byoDoc = readFileSync(path.join(REPO_ROOT, "apps/web/content/docs/bring-your-own-agent.md"), "utf8");
    expect(byoDoc).toContain(`Release key: \`${fingerprint}\`.`);
    expect(byoDoc).toContain("Check it matches the one here and on **Agents, Set up**, and stop if it differs.");
    expect(byoDoc).toContain("If the release ever shows as unsigned, your agent stays in practice mode.");
  });

  it("matches the pinned skill's frogfarm-agent MCP and CLI commands and passes the active live chain ID into all snippets", () => {
    const installDoc = readFileSync(
      path.join(REPO_ROOT, "apps/web/public/agents/v1/0.1.0/references/install.md"),
      "utf8",
    );
    const vault = byoVectors.vault;
    const snippets = buildByoSetupSnippets(vault);

    const parsedOpenCode = JSON.parse(snippets.opencodeJson) as {
      mcp: { frogfarm: { type: string; command: string[]; enabled: boolean } };
    };
    expect(parsedOpenCode.mcp.frogfarm.type).toBe("local");
    expect(parsedOpenCode.mcp.frogfarm.command).toEqual([
      "/abs/path/frogfarm-agent",
      "mcp",
      "--chain",
      "296",
      "--vault",
      vault,
      "--practice",
    ]);
    expect(parsedOpenCode.mcp.frogfarm.enabled).toBe(true);

    const parsedMcp = JSON.parse(snippets.claudeMcp) as {
      mcpServers: { frogfarm: { command: string; args: string[] } };
    };
    expect(parsedMcp.mcpServers.frogfarm.command).toBe("/abs/path/frogfarm-agent");
    expect(parsedMcp.mcpServers.frogfarm.args).toEqual(["mcp", "--chain", "296", "--vault", vault, "--practice"]);
    expect(installDoc).toContain('"/abs/path/frogfarm-agent"');

    expect(snippets.codexToml).toContain("[mcp_servers.frogfarm]");
    expect(snippets.codexToml).toContain('command = "/abs/path/frogfarm-agent"');
    expect(snippets.codexToml).toContain(`args = ["mcp", "--chain", "296", "--vault", "${vault}", "--practice"]`);

    expect(snippets.manualCli).toContain(`./frogfarm-agent status --chain 296 --vault ${vault}`);
    expect(snippets.manualCli).not.toContain("--json");
    expect(snippets.manualCli).toContain("./frogfarm-agent tools");
    expect(snippets.manualCli).toContain("call propose_permission");
    expect(snippets.manualCli).not.toContain("propose permission");
    expect(installDoc).toContain("frogfarm-agent call propose_permission");

    // Non-296 live BYO chains (e.g. Base Sepolia 84532) receive their chain ID across every host snippet and ByoPanel
    const sepoliaSnippets = buildByoSetupSnippets(vault, undefined, 84532);
    const parsedSepoliaOpenCode = JSON.parse(sepoliaSnippets.opencodeJson) as {
      mcp: { frogfarm: { command: string[] } };
    };
    expect(parsedSepoliaOpenCode.mcp.frogfarm.command).toEqual([
      "/abs/path/frogfarm-agent",
      "mcp",
      "--chain",
      "84532",
      "--vault",
      vault,
      "--practice",
    ]);
    const parsedSepoliaClaude = JSON.parse(sepoliaSnippets.claudeMcp) as {
      mcpServers: { frogfarm: { args: string[] } };
    };
    expect(parsedSepoliaClaude.mcpServers.frogfarm.args).toEqual(["mcp", "--chain", "84532", "--vault", vault, "--practice"]);
    expect(sepoliaSnippets.codexToml).toContain(`args = ["mcp", "--chain", "84532", "--vault", "${vault}", "--practice"]`);
    expect(sepoliaSnippets.manualCli).toContain(`./frogfarm-agent status --chain 84532 --vault ${vault}`);
    expect(sepoliaSnippets.manualCli).toContain(`--chain 84532 --vault ${vault}`);
    expect(sepoliaSnippets.manualCli).not.toContain("--chain 296");

    const sepoliaPanelText = stripTags(
      renderToStaticMarkup(createElement(ByoPanel, { vault: vault as Address, chainId: 84532 })),
    );
    expect(sepoliaPanelText).toContain('"--chain", "84532"');
    expect(sepoliaPanelText).not.toContain('"--chain", "296"');

    // Manual CLI build command must not leak literal <os>/<arch> placeholders or duplicate GOTOOLCHAIN
    expect(snippets.manualCli).not.toContain("<os>");
    expect(snippets.manualCli).not.toContain("<arch>");
    expect(snippets.manualCli).not.toMatch(/GOTOOLCHAIN=.*GOTOOLCHAIN=/);
    expect(snippets.manualCli).toContain(
      "CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o frogfarm-agent ./cmd/frogfarm-agent",
    );
    expect(formatByoBuildCommand(undefined, { os: "darwin", arch: "arm64" })).toContain(
      "GOOS=darwin GOARCH=arm64 go build",
    );
    expect(buildByoSetupSnippets(vault, { os: "linux", arch: "amd64" }).manualCli).toContain(
      "GOOS=linux GOARCH=amd64",
    );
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
    // The wallet strip shows only after a cancelled prompt; the vault drops the hand-holding line otherwise.
    expect(html).not.toContain("ff-wallet-strip");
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
      priceBound: "vault-floor",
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
      replacingGrantIds: [6n, 7n],
      activePlanLabel: "Trench Digger",
      estimatedFeeLabel: "0.47 HBAR",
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
        operatorBalanceWei: 2_000_000_000_000_000_000n,
        gasFeeEstimateLabel: "0.05 HBAR",
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    const text = stripTags(html);

    // 4-word fingerprint + suffix from lib/byo (rendered once visually + sr-only + Copy code button)
    expect(text).toContain(verified.fingerprint.display);
    expect(text).toContain("Copy code");
    expect(html).toContain(`<span class="sr-only">${verified.fingerprint.display}</span>`);
    for (const word of verified.fingerprint.words) {
      expect(text).toContain(word);
    }

    // Typed fields + shared primitives + plain copy (P1, P2, B2 + live audit 1, 2, 3)
    expect(html).toContain("ff-plan-path");
    expect(html).toContain("ff-metric-tile");
    expect(html).toContain("ff-wallet-card");
    expect(html).toContain("home-beat-num");
    expect(html).not.toContain("byo-step-num");
    expect(html).not.toContain("money-tile-head");
    expect(html).toContain('class="barn-disabled-reason"');
    expect(text).toContain("Tick the 4-word code box above first.");
    expect(text).toContain("Your own agent · Not run by Frog Farm");
    expect(text).toContain("Agent operator gas");
    expect(text).toContain("2 HBAR · Ready for swap fees");
    expect(text).toContain("tUSDC to tWBTC");
    expect(text).toContain("10 tUSDC");
    expect(text).toContain("30 tUSDC");
    expect(text).toContain("2 trades per 6 hours");
    expect(text).toContain("Max total");
    expect(text).toContain("Limited by cash in your vault");
    expect(text).toContain("Chainlink price check active");
    expect(text).not.toContain("Gross ceiling");
    expect(text).not.toContain("Clamped to");
    expect(text).not.toContain("Adapter: OracleSwapAdapter");
    expect(text).not.toContain("atomic transaction");
    expect(text).toContain("Before your wallet opens");
    expect(text).toContain("about 0.47 HBAR");
    expect(text).not.toContain("Network fee estimated when your wallet opens");
    // Live audit #1: named replaced permissions appear in main text, not only fine print
    expect(text).toContain("Replace Trench Digger with your own agent.");
    expect(text).toContain("Ends your current Trench Digger plan: permissions 6 and 7");
    expect(text).toContain("Replace plan and sign");
    // Live audit #3: Send gas button is NOT placed next to Sign
    expect(text).not.toContain("Send gas to your agent");

    // Zero agent prose anywhere (even though the vector JSON carries agentName & planNote)
    if (verified.finePrint.agentName) {
      expect(text).not.toContain(verified.finePrint.agentName);
    }
    if (verified.finePrint.planNote) {
      expect(text).not.toContain(verified.finePrint.planNote);
    }
  });

  it("formats replaced plan and permissions in main text and shows operator gas balance before suggesting a low-gas top-up", async () => {
    expect(formatReplacedPlanSentence("Trench Digger", [6n, 7n])).toBe(
      "Ends your current Trench Digger plan: permissions 6 and 7",
    );
    expect(formatReplacedPlanSentence("Weathervane", [1n])).toBe(
      "Ends your current Weathervane plan: permission 1",
    );
    expect(formatReplacedPlanSentence(undefined, [6n, 7n])).toBe(
      "Ends your current plan: permissions 6 and 7",
    );
    expect(formatReplacedPlanSentence("your current agent", [4n, 5n, 6n])).toBe(
      "Ends your current agent plan: permissions 4, 5, and 6",
    );

    const hbar = { symbol: "HBAR", decimals: 18 };
    expect(describeOperatorGasBalance(2_000_000_000_000_000_000n, hbar)).toMatchObject({
      status: "funded",
      balanceLabel: "2 HBAR",
    });
    expect(describeOperatorGasBalance(250_000_000_000_000_000n, hbar)).toMatchObject({
      status: "low",
      balanceLabel: "0.25 HBAR",
    });
    expect(describeOperatorGasBalance(0n, hbar)).toMatchObject({
      status: "low",
      balanceLabel: "0 HBAR",
    });
    expect(describeOperatorGasBalance(undefined, hbar)).toMatchObject({
      status: "unknown",
    });

    const vec = vectorCase("pairing-with-initial-grant");
    const hash = new URL(vec.link!).hash;
    const verified = await verifyPairingBundle(decodeFragment(hash), byoVectors.chainId);
    const initialGrant = verified.initial!.payload.kind === "permit.grant" ? verified.initial!.payload.grant : undefined;
    const readyReview: PairReviewState = {
      kind: "ready",
      pairing: verified,
      risk: "Check carefully",
      priceBound: "vault-floor",
      transaction: { chainId: 296, account: owner, to: verified.pairing.vault, data: "0xac9650d8" as Hex, value: 0n },
      proposedGrant: initialGrant!,
      effectiveGrant: initialGrant!,
      assets: SAMPLE_ASSETS,
      replacingGrantIds: [6n, 7n],
      activePlanLabel: "Trench Digger",
      estimatedFeeLabel: "0.47 HBAR",
      nowSeconds: verified.pairing.issuedAt,
    };
    const confirmedTx = {
      status: "confirmed" as const,
      hash: "0x3333333333333333333333333333333333333333333333333333333333333333" as Hex,
    };

    // Funded operator (2 HBAR) -> shows balance first, says no top-up needed, collapses optional extra form
    const fundedHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: readyReview,
        operatorBalanceWei: 2_000_000_000_000_000_000n,
        txState: confirmedTx,
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    const fundedText = stripTags(fundedHtml);
    expect(fundedHtml).toContain('data-operator-gas="funded"');
    expect(fundedText).toContain("Current HBAR balance");
    expect(fundedText).toContain("2 HBAR");
    expect(fundedText).toContain("Gas ready");
    expect(fundedText).toContain("No top-up needed right now.");
    expect(fundedText).not.toContain("Agent operator gas is low.");
    expect(fundedHtml).toContain("<details");
    expect(fundedHtml).not.toContain('value="2.5"');

    // Low-gas operator (0.2 HBAR) -> suggests top-up with empty (non-prefilled) amount input
    const lowHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: readyReview,
        operatorBalanceWei: 200_000_000_000_000_000n,
        txState: confirmedTx,
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    const lowText = stripTags(lowHtml);
    expect(lowHtml).toContain('data-operator-gas="low"');
    expect(lowText).toContain("Current HBAR balance");
    expect(lowText).toContain("0.2 HBAR");
    expect(lowText).toContain("Low gas");
    expect(lowText).toContain("Top up agent gas");
    expect(lowText).toContain("Agent operator gas is low.");
    expect(lowText).toContain("Enter a gas amount above zero.");
    expect(lowHtml).not.toContain('value="2.5"');

    // Source checks: real settings resolution, awaited network fee, no 2.5 HBAR prefill
    const pairSrc = readFileSync(path.join(WEB_SRC, "screens/PairAgentScreen.tsx"), "utf8");
    expect(pairSrc).toContain("useCurrentFarmhandSettings");
    expect(pairSrc).toContain("describeCurrentSettingsState");
    expect(pairSrc).toContain('useState("")');
    expect(pairSrc).not.toContain('config.nativeSymbol === "HBAR" ? "2.5"');
  });

  it("uses the link's target chain name and id on preview switch-network buttons and names the link's chain on chain-mismatch without buttons", async () => {
    const baseSepoliaConfig = getChainConfig(84532)!;
    const vec = vectorCase("pairing-with-initial-grant");
    const hash = new URL(vec.link!).hash;
    const verified = await verifyPairingBundle(decodeFragment(hash), byoVectors.chainId);

    const previewHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: baseSepoliaConfig,
        account: owner,
        canSign: false,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: {
          kind: "preview-only",
          pairing: verified,
          reason: "switch-network",
          notice: "Use Hedera Testnet in your wallet to verify vault state and sign.",
          nowSeconds: verified.pairing.issuedAt,
        },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "0.01",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
        onSwitchNetwork: noop,
      }),
    );
    const previewText = stripTags(previewHtml);
    expect(previewText).toContain(`Use ${hederaConfig.name}`);
    expect(previewText).not.toContain(`Use ${baseSepoliaConfig.name}`);

    const blockedTargetHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: "#other-chain",
        onFragmentSubmit: noop,
        loading: false,
        review: { kind: "blocked", code: "chain-mismatch", targetChainId: 84532 },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "2.5",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
        onSwitchNetwork: noop,
      }),
    );
    const blockedTargetText = stripTags(blockedTargetHtml);
    expect(blockedTargetText).toContain("Frog Farm will not build this.");
    expect(blockedTargetText).toContain(baseSepoliaConfig.name);
    expect(blockedTargetText).not.toContain(hederaConfig.name);
    expect(blockedTargetHtml).not.toContain("<button");

    const unsupportedHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: "#unknown-chain",
        onFragmentSubmit: noop,
        loading: false,
        review: { kind: "blocked", code: "chain-mismatch", targetChainId: 999999 },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "2.5",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
        onSwitchNetwork: noop,
      }),
    );
    expect(stripTags(unsupportedHtml)).toContain("signed for a different network");
    expect(stripTags(unsupportedHtml)).not.toContain(hederaConfig.name);
    expect(unsupportedHtml).not.toContain("<button");
  });

  it("connects the owner wallet inline on /agents/pair and /inbox without navigating to /connect or dropping the #fragment", async () => {
    const pairVec = vectorCase("pairing-with-initial-grant");
    const pairHash = new URL(pairVec.link!).hash;
    const verifiedPairing = await verifyPairingBundle(decodeFragment(pairHash), byoVectors.chainId);

    const pairPreviewHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: undefined,
        canSign: false,
        fragmentInput: pairHash,
        onFragmentSubmit: noop,
        loading: false,
        review: {
          kind: "preview-only",
          pairing: verifiedPairing,
          reason: "connect-wallet",
          notice: "Connect the wallet that owns this vault to finish checking on-chain state and sign.",
          assets: SAMPLE_ASSETS,
          proposedGrant: verifiedPairing.initial!.payload.kind === "permit.grant" ? verifiedPairing.initial!.payload.grant : undefined,
          hasRunningPlan: true,
          nowSeconds: verifiedPairing.pairing.issuedAt,
        },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
        onConnectWallet: noop,
      }),
    );
    expect(pairPreviewHtml).toContain("<button");
    const pairPreviewText = stripTags(pairPreviewHtml);
    expect(pairPreviewText).toContain("This vault has a running plan. Pairing will replace it.");
    expect(pairPreviewText).toContain("Connect owner wallet");
    expect(pairPreviewText.indexOf("This vault has a running plan. Pairing will replace it.")).toBeLessThan(
      pairPreviewText.indexOf("Connect owner wallet"),
    );
    expect(pairPreviewHtml).not.toContain('href="/connect"');

    // Belt-and-braces sessionStorage persistence restores the pairing fragment when location.hash is empty
    const mem = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
    };
    expect(readInitialByoFragment(PAIR_FRAGMENT_SESSION_KEY, pairHash, fakeStorage)).toBe(pairHash);
    expect(readInitialByoFragment(PAIR_FRAGMENT_SESSION_KEY, "", fakeStorage)).toBe(pairHash);
    saveByoFragment(PAIR_FRAGMENT_SESSION_KEY, "#updated-fragment", fakeStorage);
    expect(readInitialByoFragment(PAIR_FRAGMENT_SESSION_KEY, "", fakeStorage)).toBe("#updated-fragment");
    clearByoFragment(PAIR_FRAGMENT_SESSION_KEY, fakeStorage);
    expect(readInitialByoFragment(PAIR_FRAGMENT_SESSION_KEY, "", fakeStorage)).toBe("");

    const propVec = vectorCase("proposal-permit-change-by-reporter");
    const propHash = new URL(propVec.link!).hash;
    const verifiedProp = await verifyProposalRequest(decodeFragment(propHash), byoVectors.chainId);

    const inboxPreviewHtml = renderToStaticMarkup(
      createElement(InboxView, {
        config: hederaConfig,
        account: undefined,
        canSign: false,
        fragmentInput: propHash,
        onFragmentSubmit: noop,
        loading: false,
        review: {
          kind: "preview-only",
          verified: verifiedProp,
          reason: "connect-wallet",
          notice: "Connect the wallet that owns this vault to check live vault state and sign.",
          assets: SAMPLE_ASSETS,
          nowSeconds: verifiedProp.proposal.issuedAt,
        },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        onDismiss: noop,
        onUndoDismiss: noop,
        onConnectWallet: noop,
      }),
    );
    expect(inboxPreviewHtml).toContain("<button");
    expect(stripTags(inboxPreviewHtml)).toContain("Connect owner wallet");
    expect(inboxPreviewHtml).not.toContain('href="/connect"');

    for (const rel of ["screens/PairAgentScreen.tsx", "screens/InboxScreen.tsx"]) {
      const source = readFileSync(path.join(WEB_SRC, rel), "utf8");
      expect(source, rel).not.toContain('href="/connect"');
      expect(source, rel).toContain("ConnectWalletModal");
    }
  });

  it("resets fingerprint, replace, drift, and danger confirmations whenever swapping between valid links or recheck revisions", async () => {
    const pairVecA = vectorCase("pairing-with-initial-grant");
    const pairHashA = new URL(pairVecA.link!).hash;
    const pairingA = await verifyPairingBundle(decodeFragment(pairHashA), byoVectors.chainId);

    const pairVecB = vectorCase("pairing-no-initial-proposal");
    const pairHashB = new URL(pairVecB.link!).hash;
    const pairingB = await verifyPairingBundle(decodeFragment(pairHashB), byoVectors.chainId);
    expect(pairingA.digest).not.toBe(pairingB.digest);

    const grantA = pairingA.initial!.payload;
    if (grantA.kind !== "permit.grant") throw new Error("Expected permit.grant");

    const buildPairReady = (pairing: typeof pairingA, recheckRevision?: number): PairReviewState => ({
      kind: "ready",
      pairing,
      risk: "Check carefully",
      priceBound: "vault-floor",
      transaction: { chainId: 296, account: owner, to: pairing.pairing.vault, data: "0x1234" as Hex, value: 0n },
      proposedGrant: grantA.grant,
      effectiveGrant: grantA.grant,
      assets: SAMPLE_ASSETS,
      replacingGrantIds: [1n],
      nowSeconds: pairing.pairing.issuedAt,
      recheckRevision,
    });

    const htmlA = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: pairHashA,
        onFragmentSubmit: noop,
        loading: false,
        review: buildPairReady(pairingA),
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
    const htmlB = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: pairHashB,
        onFragmentSubmit: noop,
        loading: false,
        review: buildPairReady(pairingB),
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
    expect(htmlA).toContain(`data-byo-confirm-key="${pairingA.digest}:0"`);
    expect(htmlB).toContain(`data-byo-confirm-key="${pairingB.digest}:0"`);

    // Scoped confirmation state confirmed for pairing A immediately resets to false/empty for pairing B
    const keyA = `${pairingA.digest}:0`;
    const keyB = `${pairingB.digest}:0`;
    const matchedA = { key: keyA, value: true };
    const replaceA = { key: keyA, value: true };
    const dangerA = { key: `${pairingA.digest}:Dangerous:0`, value: "I understand" };
    expect(resolveScopedValue(matchedA, keyA, false)).toBe(true);
    expect(resolveScopedValue(matchedA, keyB, false)).toBe(false);
    expect(resolveScopedValue(replaceA, keyB, false)).toBe(false);
    expect(resolveScopedValue(dangerA, `${pairingB.digest}:Dangerous:0`, "")).toBe("");
    // Also resets on pre-sign recheck revision bump for the same pairing digest
    expect(resolveScopedValue(matchedA, `${pairingA.digest}:1`, false)).toBe(false);

    // Same isolation for Inbox proposals A -> B and pre-sign revision bumps
    const propA = await verifyProposalRequest(decodeFragment(vectorHash("proposal-permit-change-by-reporter")), byoVectors.chainId);
    const propB = await verifyProposalRequest(decodeFragment(vectorHash("proposal-permit-revoke-reason")), byoVectors.chainId);
    expect(propA.digest).not.toBe(propB.digest);
    const driftKeyA = `${propA.digest}:100:1:0`;
    const driftKeyB = `${propB.digest}:100:1:0`;
    const driftKeyARechecked = `${propA.digest}:101:1:1`;
    expect(resolveScopedValue({ key: driftKeyA, value: true }, driftKeyA, false)).toBe(true);
    expect(resolveScopedValue({ key: driftKeyA, value: true }, driftKeyB, false)).toBe(false);
    expect(resolveScopedValue({ key: driftKeyA, value: true }, driftKeyARechecked, false)).toBe(false);

    // Live screen wrappers key the views on extractedFragment so hash navigation remounts cleanly
    const pairScreenSource = readFileSync(path.join(WEB_SRC, "screens/PairAgentScreen.tsx"), "utf8");
    expect(pairScreenSource).toContain("<PairAgentView key={extractedFragment}");
    expect(pairScreenSource).toContain("<PairAgentWithActivePlan\n          key={extractedFragment}");
    expect(readFileSync(path.join(WEB_SRC, "screens/InboxScreen.tsx"), "utf8")).toContain(
      "<InboxView\n        key={extractedFragment}",
    );
  });

  it("renders empty PairAgentView using the pinned propose_permission command name", () => {
    const html = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: "",
        onFragmentSubmit: noop,
        loading: false,
        review: { kind: "empty" },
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
    expect(text).toContain("propose_permission");
    expect(text).not.toContain("frogfarm-agent propose permission");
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

  it("renders permit.change with concrete CTA, Hide limit editor toggle, Dismiss, stateChanged warning, and inline disabled reason", async () => {
    const vec = vectorCase("proposal-permit-change-by-reporter");
    const hash = new URL(vec.link!).hash;
    const verified = await verifyProposalRequest(decodeFragment(hash), byoVectors.chainId);
    const grant = verified.payload.kind === "permit.change" ? verified.payload.grant : undefined;
    expect(grant).toBeDefined();

    const readyState: InboxReviewState = {
      kind: "ready",
      verified,
      risk: "Check carefully",
      priceBound: "vault-floor",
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
    expect(html).toContain('class="barn-disabled-reason"');
    expect(text).toContain("Your own agent · Not run by Frog Farm");
    expect(text).toContain("The vault changed since your agent asked.");
    expect(text).toContain("I checked my current vault balances and limits");
    expect(text).toContain("Tick the updated vault state box above first.");
    expect(text).toContain("Update limits in your wallet");
    expect(text).toContain("Hide limit editor");
    expect(text).not.toContain("Tighten and sign");
    expect(text).toContain("Dismiss");
    expect(text).toContain("Max total");
    expect(text).toContain("Limited by cash in your vault");
    expect(text).toContain("Chainlink price check active");
    expect(text).not.toContain("Gross ceiling");
    expect(text).not.toContain("Clamped to");
    expect(text).not.toContain("Adapter: OracleSwapAdapter");
    expect(text).toContain("Before your wallet opens");
    expect(text).toContain("about 0.52 HBAR");
    expect(text).toContain("authorized agent reporter");

    // Primary CTA is disabled until stateChanged checkbox is checked.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*<svg[\s\S]*?Update limits in your wallet/);

    // Confirmed limit change offers View activity rather than Pair another link (P5).
    const confirmedHtml = renderToStaticMarkup(
      createElement(InboxView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: readyState,
        txState: { status: "confirmed", hash: "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        onDismiss: noop,
        onUndoDismiss: noop,
      }),
    );
    const confirmedText = stripTags(confirmedHtml);
    expect(confirmedText).toContain("View activity");
    expect(confirmedText).not.toContain("Pair another link");
  });

  it("renders permit.revoke with Stop agent in your wallet, WHY YOUR AGENT ASKED, Withdraw after confirm, and zero grant # jargon", async () => {
    const vec = vectorCase("proposal-permit-revoke-reason");
    const hash = new URL(vec.link!).hash;
    const verified = await verifyProposalRequest(decodeFragment(hash), byoVectors.chainId);

    const revokeReview: InboxReviewState = {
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
    };

    const html = renderToStaticMarkup(
      createElement(InboxView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: revokeReview,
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
    expect(text).toContain("WHY YOUR AGENT ASKED");
    expect(text).not.toContain("TYPED REASON");
    expect(text).toContain("Stop agent in your wallet");
    expect(text).toContain("Dismiss");
    expect(text).not.toMatch(/grant\s*#/i);

    const confirmedHtml = renderToStaticMarkup(
      createElement(InboxView, {
        config: hederaConfig,
        account: owner,
        canSign: true,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: revokeReview,
        txState: { status: "confirmed", hash: "0x2222222222222222222222222222222222222222222222222222222222222222" as Hex },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        onDismiss: noop,
        onUndoDismiss: noop,
      }),
    );
    const confirmedText = stripTags(confirmedHtml);
    expect(confirmedText).toContain("Withdraw");
    expect(confirmedText).not.toContain("Pair another link");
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
    expect(tamperedText).not.toContain("Update limits in your wallet");
    expect(tamperedText).not.toContain("Stop agent in your wallet");
    expect(tamperedText).not.toContain("Approve limits in your wallet");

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
    expect(blockedText).not.toContain("Update limits in your wallet");
    expect(blockedText).not.toContain("Stop agent in your wallet");
    expect(blockedText).not.toContain("Approve limits in your wallet");
  });

  it("keeps every Blocked view completely button-free on both PairAgentView and InboxView across all BlockCodes", () => {
    const allCodes: BlockCode[] = [
      "malformed",
      "bad-signature",
      "signer-mismatch",
      "payload-hash-mismatch",
      "payload-invalid",
      "payload-too-large",
      "operator-equals-reporter",
      "nonzero-playbook",
      "unknown-kind",
      "bad-expiry",
      "expired",
      "clock-skew",
      "chain-mismatch",
      "reporter-not-authorized",
      "unsupported-deployment",
      "vault-mismatch",
      "unverified-vault",
      "owner-mismatch",
      "operator-is-owner",
      "operator-is-vault",
      "operator-is-house",
      "operator-has-code",
      "grant-operator-mismatch",
      "replace-required",
      "state-unavailable",
      "adapter-not-reviewed",
      "adapter-disabled",
      "token-not-reviewed",
      "oracle-policy",
      "route-not-reviewed",
      "grant-expired",
      "invalid-tightening",
      "simulation-failed",
    ];

    for (const code of allCodes) {
      const pairHtml = renderToStaticMarkup(
        createElement(PairAgentView, {
          config: hederaConfig,
          account: owner,
          canSign: true,
          fragmentInput: "#blocked",
          onFragmentSubmit: noop,
          loading: false,
          review: { kind: "blocked", code, targetChainId: code === "chain-mismatch" ? 84532 : undefined },
          txState: { status: "idle" },
          txCancelled: false,
          onApplyTightening: noop,
          onSign: noop,
          gasAmount: "2.5",
          onGasAmountChange: noop,
          gasTxState: { status: "idle" },
          gasTxCancelled: false,
          onSendGas: noop,
          onRetry: noop,
          onSwitchNetwork: noop,
          onConnectWallet: noop,
        }),
      );
      expect(pairHtml, `PairAgentView blocked(${code})`).not.toContain("<button");
      const pairCard = pairHtml.slice(pairHtml.indexOf("byo-blocked-card"));
      expect(pairCard, `PairAgentView blocked card(${code})`).not.toContain("game-btn");
      expect(pairCard, `PairAgentView blocked card(${code})`).not.toContain("<form");

      const inboxHtml = renderToStaticMarkup(
        createElement(InboxView, {
          config: hederaConfig,
          account: owner,
          canSign: true,
          fragmentInput: "#blocked",
          onFragmentSubmit: noop,
          loading: false,
          review: { kind: "blocked", code, targetChainId: code === "chain-mismatch" ? 84532 : undefined },
          txState: { status: "idle" },
          txCancelled: false,
          onApplyTightening: noop,
          onSign: noop,
          onDismiss: noop,
          onUndoDismiss: noop,
          onRetry: noop,
          onSwitchNetwork: noop,
          onConnectWallet: noop,
        }),
      );
      expect(inboxHtml, `InboxView blocked(${code})`).not.toContain("<button");
      const inboxCard = inboxHtml.slice(inboxHtml.indexOf("byo-blocked-card"));
      expect(inboxCard, `InboxView blocked card(${code})`).not.toContain("game-btn");
      expect(inboxCard, `InboxView blocked card(${code})`).not.toContain("<form");
    }
  });

  it("stops before sendTransaction and asks again when pre-sign re-review sees stateChanged, risk, grant, or tx drift", async () => {
    const propHash = vectorHash("proposal-permit-change-by-reporter");
    const verified = await verifyProposalRequest(decodeFragment(propHash), byoVectors.chainId);
    if (verified.payload.kind !== "permit.change") throw new Error("Expected permit.change");
    const baseTx = {
      chainId: 296,
      account: owner,
      to: verified.proposal.vault,
      data: "0x12345678" as Hex,
      value: 0n as const,
    };
    const baseGrant = verified.payload.grant;

    const current = {
      digest: verified.digest,
      stateChanged: false,
      risk: "Routine" as const,
      effectiveGrant: baseGrant,
      transaction: baseTx,
    };

    // Unchanged except newer blockNumber -> safe to proceed
    expect(
      checkPreSignProposalDrift(current, {
        verified,
        risk: "Routine",
        stateChanged: false,
        blockNumber: 1200n,
        grant: baseGrant,
        assets: SAMPLE_ASSETS,
        transaction: baseTx,
      }),
    ).toEqual({ outcome: "unchanged", transaction: baseTx });

    // Vault state changed between review and sign -> stop and reconfirm
    const stateDrift = checkPreSignProposalDrift(current, {
      verified,
      risk: "Routine",
      stateChanged: true,
      blockNumber: 1201n,
      grant: baseGrant,
      assets: SAMPLE_ASSETS,
      transaction: baseTx,
    });
    expect(stateDrift.outcome).toBe("changed");
    if (stateDrift.outcome === "changed") {
      expect(stateDrift.notice).toContain("The vault changed since you reviewed this request.");
    }

    // Risk escalated -> stop and reconfirm
    const riskDrift = checkPreSignProposalDrift(current, {
      verified,
      risk: "Dangerous",
      stateChanged: false,
      blockNumber: 1201n,
      grant: baseGrant,
      assets: SAMPLE_ASSETS,
      transaction: baseTx,
    });
    expect(riskDrift.outcome).toBe("changed");

    // Effective grant changed -> stop and reconfirm
    const grantDrift = checkPreSignProposalDrift(current, {
      verified,
      risk: "Routine",
      stateChanged: false,
      blockNumber: 1201n,
      grant: { ...baseGrant, totalBudget: baseGrant.totalBudget - 1n },
      assets: SAMPLE_ASSETS,
      transaction: baseTx,
    });
    expect(grantDrift.outcome).toBe("changed");

    // Built calldata changed -> stop and reconfirm
    const txDrift = checkPreSignProposalDrift(current, {
      verified,
      risk: "Routine",
      stateChanged: false,
      blockNumber: 1201n,
      grant: baseGrant,
      assets: SAMPLE_ASSETS,
      transaction: { ...baseTx, data: "0xdeadbeef" as Hex },
    });
    expect(txDrift.outcome).toBe("changed");

    // Blocked on re-review -> block
    expect(checkPreSignProposalDrift(current, { risk: "Blocked", code: "reporter-not-authorized" })).toEqual({
      outcome: "blocked",
      code: "reporter-not-authorized",
    });

    // Pairing pre-sign drift: active grants to replace changed -> replace-changed
    const pairHash = vectorHash("pairing-with-initial-grant");
    const verifiedPairing = await verifyPairingBundle(decodeFragment(pairHash), byoVectors.chainId);
    if (verifiedPairing.initial?.payload.kind !== "permit.grant") throw new Error("Expected permit.grant");
    const pairCurrent = {
      digest: verifiedPairing.digest,
      risk: "Check carefully" as const,
      effectiveGrant: verifiedPairing.initial.payload.grant,
      transaction: baseTx,
    };
    expect(
      checkPreSignPairingDrift(pairCurrent, {
        risk: "Blocked",
        code: "replace-required",
        activeGrantIds: [3n],
      }),
    ).toEqual({ outcome: "replace-changed", activeGrantIds: [3n] });
    expect(
      checkPreSignPairingDrift(pairCurrent, {
        pairing: verifiedPairing,
        risk: "Dangerous",
        grant: verifiedPairing.initial.payload.grant,
        assets: SAMPLE_ASSETS,
        transaction: baseTx,
      }).outcome,
    ).toBe("changed");
  });

  it("readVaultHasRunningPlan verifies FrogVaultFactory origin first, bounds grant scans, and respects AbortSignal", async () => {
    const vault = "0x1111111111111111111111111111111111111111" as Address;
    const owner = "0x2222222222222222222222222222222222222222" as Address;
    const operator = "0x3333333333333333333333333333333333333333" as Address;
    const factory = hederaConfig.factory!;
    const deployBlock = hederaConfig.factoryDeployBlock ?? 100n;
    const nowTs = 1_800_000_000n;

    type PreviewClient = Pick<
      PublicClient,
      "getChainId" | "getCode" | "getBlockNumber" | "getLogs" | "readContract" | "getBlock"
    >;

    const makeClient = (opts: {
      chainId?: number;
      code?: Hex | undefined;
      factoryVerified?: boolean;
      nextGrantId?: bigint;
      grantActive?: boolean;
      // Undefined models the deployed Hedera testnet factory, which predates isVault (no data, log-scan fallback).
      factoryIsVault?: boolean;
    }) => {
      const readContract = vi.fn(async (req: { address: Address; functionName: string; args?: readonly unknown[] }) => {
        if (req.functionName === "isVault") {
          if (req.address !== factory) throw new Error(`isVault read from ${req.address}, not the factory`);
          if (opts.factoryIsVault === undefined) throw new ContractFunctionZeroDataError({ functionName: "isVault" });
          return opts.factoryIsVault;
        }
        if (req.functionName === "nextGrantId") return opts.nextGrantId ?? 2n;
        if (req.functionName === "grantInvalidated") return false;
        if (req.functionName === "getGrant") {
          return {
            operator,
            adapter: pinned296.adapters[0].address as Address,
            tokenIn: pinned296.tokens.tUSDC.address as Address,
            tokenOut: pinned296.tokens.tWBTC.address as Address,
            maxAmountPerTrade: 10_000_000n,
            totalBudget: 30_000_000n,
            spent: 0n,
            expiry: opts.grantActive ? nowTs + 3_600n : nowTs - 10n,
            revoked: false,
            maxExecutionsPerWindow: 2,
            windowSeconds: 21_600,
            windowStart: 0n,
            executionsInWindow: 0,
          };
        }
        if (req.functionName === "executionsRemaining") return [2n, 0n] as const;
        throw new Error(`Unexpected readContract: ${req.functionName}`);
      });
      const getBlock = vi.fn(async () => ({ timestamp: nowTs, number: deployBlock + 5n }));
      const getCode = vi.fn(async () => opts.code ?? ("0x6080" as Hex));
      const getBlockNumber = vi.fn(async () => deployBlock + 5n);
      const getLogs = vi.fn(async () =>
        opts.factoryVerified
          ? [
              {
                removed: false,
                address: factory,
                args: { vault, owner },
                blockNumber: deployBlock + 1n,
                transactionHash: ("0x" + "aa".repeat(32)) as Hex,
              },
            ]
          : [],
      );
      const getChainId = vi.fn(async () => opts.chainId ?? hederaConfig.id);
      return {
        client: { getChainId, getCode, getBlockNumber, getLogs, readContract, getBlock } as unknown as PreviewClient,
        spies: { getChainId, getCode, getBlockNumber, getLogs, readContract, getBlock },
      };
    };

    // The factory's own isVault read is the origin check; every other read targets the vault and must wait for it.
    const vaultReads = (spy: typeof unverified.spies.readContract) =>
      spy.mock.calls.filter(([req]) => !(req.functionName === "isVault" && req.address === factory));

    // 1. Unverified vault (no factory VaultCreated log): returns false and NEVER reads nextGrantId/getGrant/getBlock
    const unverified = makeClient({ factoryVerified: false, nextGrantId: 999_999n, grantActive: true });
    expect(await readVaultHasRunningPlan(unverified.client, hederaConfig, vault)).toBe(false);
    expect(vaultReads(unverified.spies.readContract)).toEqual([]);
    expect(unverified.spies.getBlock).not.toHaveBeenCalled();

    // 1b. A hardened factory answering isVault false: false, no vault reads, and no log scan either.
    const refused = makeClient({ factoryVerified: true, factoryIsVault: false, nextGrantId: 2n, grantActive: true });
    expect(await readVaultHasRunningPlan(refused.client, hederaConfig, vault)).toBe(false);
    expect(refused.spies.readContract).toHaveBeenCalledTimes(1);
    expect(vaultReads(refused.spies.readContract)).toEqual([]);
    expect(refused.spies.getLogs).not.toHaveBeenCalled();
    expect(refused.spies.getBlock).not.toHaveBeenCalled();

    // 1c. A hardened factory answering isVault true verifies the origin without logs.
    const registered = makeClient({ factoryVerified: false, factoryIsVault: true, nextGrantId: 2n, grantActive: true });
    expect(await readVaultHasRunningPlan(registered.client, hederaConfig, vault)).toBe(true);
    expect(registered.spies.getLogs).not.toHaveBeenCalled();

    // 2. Wrong chain ID on client: returns false and NEVER queries code/logs/contract
    const wrongChain = makeClient({ chainId: 84532, factoryVerified: true, grantActive: true });
    expect(await readVaultHasRunningPlan(wrongChain.client, hederaConfig, vault)).toBe(false);
    expect(wrongChain.spies.getCode).not.toHaveBeenCalled();
    expect(wrongChain.spies.readContract).not.toHaveBeenCalled();

    // 3. Verified factory vault with an active grant: returns true
    const active = makeClient({ factoryVerified: true, nextGrantId: 2n, grantActive: true });
    expect(await readVaultHasRunningPlan(active.client, hederaConfig, vault)).toBe(true);
    expect(active.spies.readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: "nextGrantId" }));

    // 4. Verified factory vault with only expired grants: returns false
    const expired = makeClient({ factoryVerified: true, nextGrantId: 2n, grantActive: false });
    expect(await readVaultHasRunningPlan(expired.client, hederaConfig, vault)).toBe(false);

    // 5. Verified vault whose nextGrantId exceeds MAX_PREVIEW_GRANT_SCAN: returns false without paging getGrant
    const huge = makeClient({
      factoryVerified: true,
      nextGrantId: MAX_PREVIEW_GRANT_SCAN + 50n,
      grantActive: true,
    });
    expect(await readVaultHasRunningPlan(huge.client, hederaConfig, vault)).toBe(false);
    expect(vaultReads(huge.spies.readContract)).toHaveLength(1);
    expect(huge.spies.readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: "nextGrantId" }));

    // 6. Aborted signal: returns false immediately with zero RPC calls
    const abortedController = new AbortController();
    abortedController.abort();
    const aborted = makeClient({ factoryVerified: true, nextGrantId: 2n, grantActive: true });
    expect(await readVaultHasRunningPlan(aborted.client, hederaConfig, vault, abortedController.signal)).toBe(false);
    expect(aborted.spies.getChainId).not.toHaveBeenCalled();
    expect(aborted.spies.readContract).not.toHaveBeenCalled();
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
    expect(describeBlockCode("oracle-check-required")).toMatchObject({
      heading: "Price check required on this route.",
      detail: ORACLE_CHECK_REQUIRED_TEXT,
    });
    expect(describePriceBound("vault-floor")).toMatchObject({
      label: "Chainlink checked",
      kind: "neutral",
      tileNote: "Chainlink price check active",
    });
    expect(describePriceBound("guard-twap")).toMatchObject({
      label: "Guarded TWAP",
      kind: "info",
      tileNote: "Guarded adapter TWAP slippage floor",
    });
    expect(describePriceBound("unbounded", true)).toMatchObject({
      label: "No on-chain price bound",
      kind: "warning",
      finePrint: "Unbounded on-chain · testnet only",
    });
    expect(describePriceBound("unbounded", false)).toMatchObject({
      label: "No on-chain price bound",
      kind: "danger",
      finePrint: "Unbounded on-chain · blocked on mainnet",
    });
    expect(describePriceBound(undefined)).toMatchObject({
      label: "Price bound unknown",
      kind: "danger",
      tileNote: "Price bound could not be verified",
    });

    // Blocked on mainnet with code "unbounded-price"
    const mainnetBlockedHtml = renderToStaticMarkup(
      createElement(InboxView, {
        config: baseConfig,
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

    // Blocked with code "oracle-check-required"
    const oracleRequiredBlockedHtml = renderToStaticMarkup(
      createElement(InboxView, {
        config: baseConfig,
        account: owner,
        canSign: true,
        fragmentInput: "#oracle-required",
        onFragmentSubmit: noop,
        loading: false,
        review: { kind: "blocked", code: "oracle-check-required" },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        onDismiss: noop,
        onUndoDismiss: noop,
      }),
    );
    expect(stripTags(oracleRequiredBlockedHtml)).toContain("Price check required on this route.");
    expect(stripTags(oracleRequiredBlockedHtml)).toContain(ORACLE_CHECK_REQUIRED_TEXT);

    // Ready on testnet with priceBound: "unbounded" -> Dangerous + honest warning (NOT "Chainlink checked" / "Chainlink price check active")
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
    expect(unboundedInboxText).toContain("Turn the Chainlink price check on or use a guarded adapter");
    expect(unboundedInboxText).not.toContain("Chainlink checked");
    expect(unboundedInboxText).not.toContain("Chainlink price check active");

    // Ready on MAINNET with priceBound: "unbounded" fails closed: danger notice, Sign disabled, no "I understand" bypass
    const mainnetUnboundedInboxHtml = renderToStaticMarkup(
      createElement(InboxView, {
        config: baseConfig,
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
            chainId: baseConfig.id,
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
    expect(mainnetUnboundedInboxHtml).toContain("notice-danger");
    expect(mainnetUnboundedInboxHtml).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*<svg[\s\S]*?Update limits in your wallet/);
    expect(mainnetUnboundedInboxHtml).not.toContain('placeholder="I understand"');
    const mainnetUnboundedInboxText = stripTags(mainnetUnboundedInboxHtml);
    expect(mainnetUnboundedInboxText).toContain("Blocked on mainnet");
    expect(mainnetUnboundedInboxText).not.toContain("Testnet only");
    expect(mainnetUnboundedInboxText).not.toContain("Chainlink price check active");

    // Ready non-revoke InboxView with priceBound: undefined fails closed (never claims Chainlink checked; Sign disabled)
    const unknownBoundInboxHtml = renderToStaticMarkup(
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
          risk: "Check carefully",
          priceBound: undefined,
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
    expect(unknownBoundInboxHtml).toContain("notice-danger");
    expect(unknownBoundInboxHtml).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*<svg[\s\S]*?Update limits in your wallet/);
    const unknownBoundInboxText = stripTags(unknownBoundInboxHtml);
    expect(unknownBoundInboxText).toContain("Price bound unknown");
    expect(unknownBoundInboxText).not.toContain("Chainlink checked");
    expect(unknownBoundInboxText).not.toContain("Chainlink price check active");

    // Ready on testnet PairAgentView with priceBound: "unbounded" uses honest unbounded remedy (never "High-risk testnet permission." / "Tighten the numbers below")
    const testnetUnboundedPairHtml = renderToStaticMarkup(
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
          risk: "Dangerous",
          priceBound: "unbounded",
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
    const testnetUnboundedPairText = stripTags(testnetUnboundedPairHtml);
    expect(testnetUnboundedPairText).toContain("Tightening amounts below does not add a price floor.");
    expect(testnetUnboundedPairText).toContain("Turn the Chainlink price check on or use a guarded adapter");
    expect(testnetUnboundedPairText).not.toContain("High-risk testnet permission.");
    expect(testnetUnboundedPairText).not.toContain("Tighten the numbers below");
    expect(testnetUnboundedPairText).not.toContain("Chainlink price check active");

    // Ready on a live non-testnet PairAgentView with priceBound: "unbounded" fails closed: danger notice, Sign disabled, no "I understand" bypass
    const liveMainnetConfig = { ...hederaConfig, testnet: false };
    const mainnetUnboundedPairHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: liveMainnetConfig,
        account: owner,
        canSign: true,
        fragmentInput: pairingHash,
        onFragmentSubmit: noop,
        loading: false,
        review: {
          kind: "ready",
          pairing: verifiedPairing,
          risk: "Dangerous",
          priceBound: "unbounded",
          transaction: {
            chainId: liveMainnetConfig.id,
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
        gasAmount: "",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    expect(mainnetUnboundedPairHtml).toContain("notice-danger");
    expect(mainnetUnboundedPairHtml).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*<svg[\s\S]*?Sign with owner wallet/);
    expect(mainnetUnboundedPairHtml).not.toContain('placeholder="I understand"');
    const mainnetUnboundedPairText = stripTags(mainnetUnboundedPairHtml);
    expect(mainnetUnboundedPairText).toContain("Blocked on mainnet");
    expect(mainnetUnboundedPairText).not.toContain("Testnet only");

    // Non-empty review on a not-deployed mainnet (Base 8453) is gated to not-deployed with no Sign button
    const notDeployedPairHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: baseConfig,
        account: owner,
        canSign: true,
        fragmentInput: pairingHash,
        onFragmentSubmit: noop,
        loading: false,
        review: {
          kind: "ready",
          pairing: verifiedPairing,
          risk: "Check carefully",
          priceBound: "vault-floor",
          transaction: {
            chainId: baseConfig.id,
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
        gasAmount: "",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    expect(notDeployedPairHtml).toContain('data-byo-state="not-deployed"');
    expect(stripTags(notDeployedPairHtml)).toContain("Not deployed yet on Base.");
    expect(notDeployedPairHtml).not.toContain("Sign with owner wallet");

    // Ready PairAgentView with priceBound: undefined fails closed (never claims Chainlink checked; Sign disabled)
    const unknownBoundPairHtml = renderToStaticMarkup(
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
          priceBound: undefined,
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
        gasAmount: "",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    expect(unknownBoundPairHtml).toContain("notice-danger");
    expect(unknownBoundPairHtml).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*<svg[\s\S]*?Sign with owner wallet/);
    const unknownBoundPairText = stripTags(unknownBoundPairHtml);
    expect(unknownBoundPairText).toContain("Price bound unknown");
    expect(unknownBoundPairText).not.toContain("Chainlink checked");
    expect(unknownBoundPairText).not.toContain("Chainlink price check active");

    // Ready with priceBound: "guard-twap" in PairAgentView -> "Guarded TWAP" (NOT "Chainlink checked" / "Chainlink price check active")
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
    expect(guardedPairText).toContain("Guarded adapter TWAP slippage floor");
    expect(guardedPairText).not.toContain("Chainlink checked");
    expect(guardedPairText).not.toContain("Chainlink price check active");
  });
});

describe("U5 copy rules, CSS token purity, and lib/byo delegation guardrails", () => {
  const byoTsxFiles = [
    "components/byo/ByoBadge.tsx",
    "components/byo/ByoCard.tsx",
    "components/byo/ByoPanel.tsx",
    "components/byo/IndexedProposalsList.tsx",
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
    expect(added).not.toContain(".byo-step-num");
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
