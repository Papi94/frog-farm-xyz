import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address, Hex, PublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import { DepositForm, needsDepositTokens } from "@/components/DepositForm";
import {
  FaucetCardView,
  explorerLabel,
  formatCooldownTime,
  formatFaucetOffer,
  formatPayoutLabel,
  readEnrichedFaucetStatus,
} from "@/components/FaucetCard";
import { baseConfig, baseSepoliaConfig, hederaConfig, hederaTestnetConfig } from "@/config/chains";
import { faucetAddress, type FaucetPayout, type FaucetStatus } from "@/lib/faucet";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const WEB_SRC = path.join(REPO_ROOT, "apps/web/src");

const ACCOUNT = "0x1111111111111111111111111111111111111111" as Address;
const VAULT = "0x2222222222222222222222222222222222222222" as Address;
const BASE_FAUCET = "0x4444444444444444444444444444444444444444" as Address;
const BASE_DEMO_USD = "0x5555555555555555555555555555555555555555" as Address;
const BASE_DEMO_STOCK = "0x6666666666666666666666666666666666666666" as Address;
const TX_HASH = "0x3333333333333333333333333333333333333333333333333333333333333333" as Hex;
const DAY = 86_400n;
const noop = () => {};

const [tUSDC, tWBTC] = hederaTestnetConfig.tokens;
const HEDERA_FAUCET = faucetAddress(hederaTestnetConfig)!;

function samplePayouts(): readonly [FaucetPayout, FaucetPayout] {
  return [
    { token: tUSDC.address, amount: 1_000_000_000n, balance: 500_000_000_000n, info: tUSDC },
    { token: tWBTC.address, amount: 1_000_000n, balance: 500_000_000n, info: tWBTC },
  ];
}

function sampleStatus(overrides: Partial<FaucetStatus> = {}): FaucetStatus {
  return {
    faucet: HEDERA_FAUCET,
    account: ACCOUNT,
    paused: false,
    lastClaim: 0n,
    cooldownSeconds: DAY,
    payouts: samplePayouts(),
    nextClaimAt: 0n,
    state: { status: "ready" },
    ...overrides,
  };
}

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

describe("FaucetCard formatting and explorer helpers", () => {
  it("formats payouts, offer copy, cooldown times, and explorer names from config and contract values", () => {
    const payouts = samplePayouts();
    expect(formatPayoutLabel(payouts[0])).toBe("1,000 tUSDC");
    expect(formatPayoutLabel(payouts[1])).toBe("0.01 tWBTC");
    expect(formatFaucetOffer(payouts, DAY)).toBe("Get 1,000 tUSDC and 0.01 tWBTC to try Frog Farm. Once a day.");
    expect(formatFaucetOffer(payouts, 3_600n)).toBe("Get 1,000 tUSDC and 0.01 tWBTC to try Frog Farm. Once every 1h.");
    expect(formatCooldownTime(1_800_086_400n)).toBe("Jan 16, 2027 · 08:00 UTC");
    expect(explorerLabel(hederaTestnetConfig)).toBe("HashScan");
    expect(explorerLabel(baseSepoliaConfig)).toBe("BaseScan");
  });

  it("enriches unknown Base Sepolia faucet tokens from on-chain ERC-20 metadata even when disconnected", async () => {
    const baseWithFaucet = { ...baseSepoliaConfig, faucet: BASE_FAUCET };
    const readContract = vi.fn(async (req: { address: Address; functionName: string }) => {
      switch (req.functionName) {
        case "paused":
          return false;
        case "lastClaim":
          return 0n;
        case "COOLDOWN":
          return DAY;
        case "tokenA":
          return BASE_DEMO_USD;
        case "tokenB":
          return BASE_DEMO_STOCK;
        case "amountA":
          return 500_000_000n;
        case "amountB":
          return 250_000_000n;
        case "balanceOf":
          return 100_000_000_000n;
        case "symbol":
          return req.address === BASE_DEMO_USD ? "tUSDC" : "tNVDA";
        case "decimals":
          return req.address === BASE_DEMO_USD ? 6 : 8;
        default:
          throw new Error(`Unexpected readContract: ${req.functionName}`);
      }
    });

    const status = await readEnrichedFaucetStatus(
      { readContract } as unknown as Pick<PublicClient, "readContract">,
      baseWithFaucet,
      undefined,
    );
    expect(formatFaucetOffer(status.payouts, status.cooldownSeconds)).toBe(
      "Get 500 tUSDC and 2.5 tNVDA to try Frog Farm. Once a day.",
    );
  });
});

describe("FaucetCardView states and owner guardrails", () => {
  it("renders nothing on mainnets or Base Sepolia until a faucet address is configured", () => {
    for (const chain of [baseConfig, hederaConfig, baseSepoliaConfig, { ...hederaConfig, faucet: HEDERA_FAUCET }]) {
      const html = renderToStaticMarkup(
        createElement(FaucetCardView, {
          config: chain,
          account: ACCOUNT,
          onChain: true,
          status: sampleStatus(),
          txState: { status: "idle" },
          onClaim: noop,
        }),
      );
      expect(html, chain.name).toBe("");
    }
  });

  it("never renders gas buttons or links to HBAR/ETH gas faucets", () => {
    const baseWithFaucet = { ...baseSepoliaConfig, faucet: BASE_FAUCET };
    const cases = [
      { config: hederaTestnetConfig, account: undefined, onChain: false },
      { config: hederaTestnetConfig, account: ACCOUNT, onChain: false },
      { config: hederaTestnetConfig, account: ACCOUNT, onChain: true },
      { config: baseWithFaucet, account: ACCOUNT, onChain: true },
    ];
    for (const c of cases) {
      const html = renderToStaticMarkup(
        createElement(FaucetCardView, {
          config: c.config,
          account: c.account,
          onChain: c.onChain,
          status: sampleStatus({ faucet: faucetAddress(c.config)! }),
          txState: { status: "idle" },
          onClaim: noop,
          onSwitchChain: noop,
        }),
      );
      expect(html).not.toMatch(/portal\.hedera\.com/i);
      expect(html).not.toMatch(/\bHBAR\b/i);
      expect(html).not.toMatch(/\bETH\b/);
      expect(html).not.toMatch(/gas faucet/i);
    }
  });

  it("renders wallet not connected, wrong chain, ready, cooldown, empty, and paused states honestly", () => {
    const disconnectedHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: undefined,
        onChain: false,
        status: sampleStatus(),
        txState: { status: "idle" },
        onClaim: noop,
      }),
    );
    expect(disconnectedHtml).toContain('data-faucet-state="disconnected"');
    expect(stripTags(disconnectedHtml)).toContain("Connect wallet");
    expect(stripTags(disconnectedHtml)).toContain("Get 1,000 tUSDC and 0.01 tWBTC to try Frog Farm. Once a day.");
    expect(stripTags(disconnectedHtml)).toContain("Connect your wallet to claim test tokens.");
    expect(disconnectedHtml).toContain("disabled");

    const wrongChainHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        onChain: false,
        status: sampleStatus(),
        txState: { status: "idle" },
        onClaim: noop,
        onSwitchChain: noop,
      }),
    );
    expect(wrongChainHtml).toContain('data-faucet-state="wrong-chain"');
    expect(stripTags(wrongChainHtml)).toContain("Wrong network");
    expect(stripTags(wrongChainHtml)).toContain(`Use ${hederaTestnetConfig.name} in your wallet to claim.`);
    expect(stripTags(wrongChainHtml)).toContain(`Use ${hederaTestnetConfig.name}`);

    const readyHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        onChain: true,
        status: sampleStatus(),
        txState: { status: "idle" },
        onClaim: noop,
      }),
    );
    expect(readyHtml).toContain('data-faucet-state="ready"');
    expect(stripTags(readyHtml)).toContain("Ready");
    expect(stripTags(readyHtml)).toContain("Get 1,000 tUSDC and 0.01 tWBTC to try Frog Farm. Once a day.");
    expect(readyHtml).not.toContain("disabled");

    const nextClaimAt = 1_800_086_400n;
    const cooldownHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        onChain: true,
        status: sampleStatus({
          lastClaim: nextClaimAt - DAY,
          nextClaimAt,
          state: { status: "cooldown", nextClaimAt, secondsLeft: 3_600n },
        }),
        txState: { status: "idle" },
        onClaim: noop,
      }),
    );
    expect(cooldownHtml).toContain('data-faucet-state="cooldown"');
    expect(stripTags(cooldownHtml)).toContain("Claimed today");
    expect(stripTags(cooldownHtml)).toContain("Come back after Jan 16, 2027 · 08:00 UTC.");
    expect(cooldownHtml).toContain("disabled");

    const customCooldownHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        onChain: true,
        status: sampleStatus({
          cooldownSeconds: 3_600n,
          lastClaim: nextClaimAt - 3_600n,
          nextClaimAt,
          state: { status: "cooldown", nextClaimAt, secondsLeft: 1_800n },
        }),
        txState: { status: "idle" },
        onClaim: noop,
      }),
    );
    expect(stripTags(customCooldownHtml)).toContain("Limit reached");

    const payouts = samplePayouts();
    const emptyPayout = { ...payouts[1], balance: 0n };
    const emptyHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        onChain: true,
        status: sampleStatus({
          payouts: [payouts[0], emptyPayout],
          state: { status: "empty", payout: emptyPayout },
        }),
        txState: { status: "idle" },
        onClaim: noop,
      }),
    );
    expect(emptyHtml).toContain('data-faucet-state="empty"');
    expect(stripTags(emptyHtml)).toContain("The faucet is out of tWBTC right now.");
    expect(emptyHtml).toContain("disabled");

    const pausedHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        onChain: true,
        status: sampleStatus({ paused: true, state: { status: "paused" } }),
        txState: { status: "idle" },
        onClaim: noop,
      }),
    );
    expect(pausedHtml).toContain('data-faucet-state="paused"');
    expect(stripTags(pausedHtml)).toContain("The test token faucet is paused right now.");
    expect(pausedHtml).toContain("disabled");
  });

  it("renders pending, confirmed, and failed tx states with HashScan on Hedera and BaseScan on Base Sepolia", () => {
    const pendingHedera = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        onChain: true,
        status: sampleStatus(),
        txState: { status: "pending", hash: TX_HASH },
        onClaim: noop,
      }),
    );
    expect(stripTags(pendingHedera)).toContain("Pending");
    expect(stripTags(pendingHedera)).toContain("Claim submitted. Waiting for confirmation.");
    expect(stripTags(pendingHedera)).toContain("View on HashScan");
    expect(pendingHedera).toContain(`https://hashscan.io/testnet/tx/${TX_HASH}`);

    const confirmedHedera = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        onChain: true,
        status: sampleStatus(),
        txState: { status: "confirmed", hash: TX_HASH },
        onClaim: noop,
      }),
    );
    expect(stripTags(confirmedHedera)).toContain("Test tokens claimed. Your balances are refreshing.");
    expect(stripTags(confirmedHedera)).toContain("View on HashScan");
    expect(confirmedHedera).toContain(`https://hashscan.io/testnet/tx/${TX_HASH}`);

    const baseWithFaucet = { ...baseSepoliaConfig, faucet: BASE_FAUCET };
    const basePayouts: readonly [FaucetPayout, FaucetPayout] = [
      {
        token: BASE_DEMO_USD,
        amount: 250_000_000n,
        balance: 50_000_000_000n,
        info: { address: BASE_DEMO_USD, symbol: "tUSDC", name: "Test USD Coin", decimals: 6, kind: "test" },
      },
      {
        token: BASE_DEMO_STOCK,
        amount: 100_000_000n,
        balance: 50_000_000_000n,
        info: { address: BASE_DEMO_STOCK, symbol: "tNVDA", name: "Test NVDA", decimals: 8, kind: "test" },
      },
    ];
    const confirmedBase = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: baseWithFaucet,
        account: ACCOUNT,
        onChain: true,
        status: sampleStatus({ faucet: BASE_FAUCET, payouts: basePayouts }),
        txState: { status: "confirmed", hash: TX_HASH },
        onClaim: noop,
      }),
    );
    expect(stripTags(confirmedBase)).toContain("Get 250 tUSDC and 1 tNVDA to try Frog Farm. Once a day.");
    expect(stripTags(confirmedBase)).toContain("View on BaseScan");
    expect(confirmedBase).toContain(`https://sepolia.basescan.org/tx/${TX_HASH}`);

    const failedBase = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: baseWithFaucet,
        account: ACCOUNT,
        onChain: true,
        status: sampleStatus({ faucet: BASE_FAUCET, payouts: basePayouts }),
        txState: { status: "failed", hash: TX_HASH, error: "Transaction reverted." },
        claimError: "The faucet claim reverted on-chain. Check your cooldown and try again.",
        onClaim: noop,
      }),
    );
    expect(stripTags(failedBase)).toContain("The faucet claim reverted on-chain.");
    expect(stripTags(failedBase)).toContain("View on BaseScan");
    expect(failedBase).toContain(`https://sepolia.basescan.org/tx/${TX_HASH}`);
  });

  it("mounts inline faucetSlot inside DepositForm when wallet has zero primary deposit tokens on Hedera or Base Sepolia", () => {
    const slot = createElement(FaucetCardView, {
      config: hederaTestnetConfig,
      account: ACCOUNT,
      onChain: true,
      status: sampleStatus(),
      txState: { status: "idle" },
      onClaim: noop,
      variant: "inline",
    });

    const zeroBalanceHtml = renderToStaticMarkup(
      createElement(DepositForm, {
        config: hederaTestnetConfig,
        vault: VAULT,
        vaultName: "Test vault",
        vaultOwner: ACCOUNT,
        account: ACCOUNT,
        onChain: true,
        verified: true,
        isOwner: true,
        tokens: [
          {
            address: tUSDC.address,
            symbol: "tUSDC",
            decimals: tUSDC.decimals,
            allowed: true,
            vaultBalance: 0n,
            walletBalance: 0n,
          },
        ],
        prepare: vi.fn(),
        simulate: vi.fn(),
        send: vi.fn(),
        faucetSlot: slot,
      }),
    );
    expect(stripTags(zeroBalanceHtml)).toContain("Get 1,000 tUSDC and 0.01 tWBTC to try Frog Farm. Once a day.");
    expect(zeroBalanceHtml).toContain("faucet-card--inline");

    const fundedBalanceHtml = renderToStaticMarkup(
      createElement(DepositForm, {
        config: hederaTestnetConfig,
        vault: VAULT,
        vaultName: "Test vault",
        vaultOwner: ACCOUNT,
        account: ACCOUNT,
        onChain: true,
        verified: true,
        isOwner: true,
        tokens: [
          {
            address: tUSDC.address,
            symbol: "tUSDC",
            decimals: tUSDC.decimals,
            allowed: true,
            vaultBalance: 0n,
            walletBalance: 500_000_000n,
          },
        ],
        prepare: vi.fn(),
        simulate: vi.fn(),
        send: vi.fn(),
        faucetSlot: slot,
      }),
    );
    expect(fundedBalanceHtml).not.toContain("faucet-card--inline");

    const [sepoliaUsdc] = baseSepoliaConfig.tokens;
    expect(
      needsDepositTokens(
        baseSepoliaConfig,
        [{ address: sepoliaUsdc.address, symbol: sepoliaUsdc.symbol, decimals: 6, allowed: true, walletBalance: 0n }],
        ACCOUNT,
      ),
    ).toBe(true);
    expect(
      needsDepositTokens(
        baseSepoliaConfig,
        [{ address: sepoliaUsdc.address, symbol: sepoliaUsdc.symbol, decimals: 6, allowed: true, walletBalance: 1_000_000n }],
        ACCOUNT,
      ),
    ).toBe(false);
  });

  it("uses lib/faucet helpers, existing useTx path, no gas links, and token-pure CSS in game.css", () => {
    const src = readFileSync(path.join(WEB_SRC, "components/FaucetCard.tsx"), "utf8");
    for (const helper of ["faucetAddress", "readFaucetStatus", "formatPayout", "buildFaucetClaim", "faucetErrorMessage", "useTx"]) {
      expect(src).toContain(helper);
    }
    expect(src).not.toMatch(/portal\.hedera\.com/i);
    expect(src).not.toMatch(/\bHBAR\b/i);

    const css = readFileSync(path.join(WEB_SRC, "styles/game.css"), "utf8");
    const start = css.indexOf("Testnet Faucet Card (.faucet-*)");
    expect(start).toBeGreaterThan(-1);
    const added = css.slice(start);
    expect(added).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(added).not.toMatch(/\brgba?\s*\(/i);
    expect(added).not.toMatch(/\bbox-shadow\s*:/i);
  });
});
