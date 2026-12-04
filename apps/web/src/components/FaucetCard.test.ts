import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address, Hex, PublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import { DepositForm, needsDepositTokens } from "@/components/DepositForm";
import {
  DripCardView,
  FaucetCardView,
  explorerLabel,
  formatCooldownTime,
  formatFaucetOffer,
  formatPayoutLabel,
  readEnrichedFaucetStatus,
} from "@/components/FaucetCard";
import { TURNSTILE_SCRIPT_URL } from "@/components/TurnstileWidget";
import { baseConfig, baseSepoliaConfig, hederaConfig, hederaTestnetConfig } from "@/config/chains";
import { SCREENS } from "@/config/routes";
import { BASE_SEPOLIA_GAS_FAUCET_URL, type DripResult, type DripStatus } from "@/lib/drip";
import { faucetAddress, type FaucetPayout, type FaucetStatus } from "@/lib/faucet";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const WEB_DIR = path.join(REPO_ROOT, "apps/web");
const WEB_SRC = path.join(WEB_DIR, "src");

const ACCOUNT = "0x1111111111111111111111111111111111111111" as Address;
const OTHER_ADDR = "0x6b78579c70ea83507a79fc7c8ca881c7ac19272F"; // mixed-case non-checksummed on purpose
const VAULT = "0x2222222222222222222222222222222222222222" as Address;
const BASE_FAUCET = "0x4444444444444444444444444444444444444444" as Address;
const BASE_DEMO_USD = "0x5555555555555555555555555555555555555555" as Address;
const BASE_DEMO_STOCK = "0x6666666666666666666666666666666666666666" as Address;
const TX_HASH = "0x3333333333333333333333333333333333333333333333333333333333333333" as Hex;
const TX_HBAR = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Hex;
const TX_USDC = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Hex;
const TX_WBTC = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as Hex;
const DAY = 86_400n;
const noop = () => {};

const [tUSDC, tWBTC] = hederaTestnetConfig.tokens;
const HEDERA_FAUCET = faucetAddress(hederaTestnetConfig)!;
const HEDERA_WITH_DRIP = {
  ...hederaTestnetConfig,
  drip: { url: "https://drip-hedera.frogfarm.xyz", turnstileSiteKey: "0x4AAAAAAA" },
};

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

function sampleDripStatus(overrides: Partial<DripStatus> = {}): DripStatus {
  return {
    status: "eligible",
    cooldownSeconds: DAY,
    amounts: [
      { symbol: "HBAR", amount: "20" },
      { symbol: "tUSDC", amount: "1000" },
      { symbol: "tWBTC", amount: "0.01" },
    ],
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

describe("DripCardView primary address-input flow (no wallet connection or signature required)", () => {
  it("renders nothing when drip is unconfigured or on mainnets", () => {
    for (const chain of [
      hederaTestnetConfig,
      baseSepoliaConfig,
      baseConfig,
      hederaConfig,
      { ...hederaConfig, drip: { url: "https://drip-hedera.frogfarm.xyz" } },
    ]) {
      const html = renderToStaticMarkup(
        createElement(DripCardView, {
          config: chain,
          addressInput: ACCOUNT,
          onAddressChange: noop,
          status: sampleDripStatus(),
          onRequestDrip: noop,
        }),
      );
      expect(html, chain.name).toBe("");
    }
  });

  it("works without a connected wallet, accepts checksum-tolerant pasted addresses, and labels button 'Send test funds'", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: HEDERA_WITH_DRIP,
        addressInput: "",
        onAddressChange: noop,
        status: sampleDripStatus(),
        onRequestDrip: noop,
      }),
    );
    expect(emptyHtml).toContain('data-faucet-mode="drip"');
    expect(emptyHtml).toContain('data-faucet-state="needs-address"');
    expect(stripTags(emptyHtml)).toContain("Wallet address");
    expect(stripTags(emptyHtml)).toContain("Send test funds");
    expect(stripTags(emptyHtml)).toContain("Enter a 0x wallet address to receive test funds.");
    expect(stripTags(emptyHtml)).not.toContain("Connect your wallet");

    const invalidHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: HEDERA_WITH_DRIP,
        addressInput: "0x1234",
        onAddressChange: noop,
        status: sampleDripStatus(),
        onRequestDrip: noop,
      }),
    );
    expect(invalidHtml).toContain('data-faucet-state="invalid-address"');
    expect(stripTags(invalidHtml)).toContain("Enter a valid 0x wallet address, 42 characters.");

    // Checksum-tolerant mixed-case address with NO connected wallet enables "Send test funds"
    const pastedReadyHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: HEDERA_WITH_DRIP,
        addressInput: OTHER_ADDR,
        onAddressChange: noop,
        connectedAccount: undefined,
        status: sampleDripStatus(),
        requiresTurnstile: true,
        turnstileReady: true,
        onRequestDrip: noop,
      }),
    );
    expect(pastedReadyHtml).toContain('data-faucet-state="eligible"');
    expect(stripTags(pastedReadyHtml)).toContain("Send test funds");
    expect(pastedReadyHtml).not.toContain("disabled");

    // Connected wallet offers quick fill when input differs, and Turnstile gates submit until ready
    const gatedHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: HEDERA_WITH_DRIP,
        addressInput: OTHER_ADDR,
        onAddressChange: noop,
        connectedAccount: ACCOUNT,
        onUseConnectedWallet: noop,
        status: sampleDripStatus(),
        requiresTurnstile: true,
        turnstileReady: false,
        contextNote: "Creating a vault uses about 5 HBAR. Your wallet has 0.25 HBAR.",
        onRequestDrip: noop,
      }),
    );
    const gatedText = stripTags(gatedHtml);
    expect(gatedText).toContain("Use connected wallet");
    expect(gatedText).toContain("Creating a vault uses about 5 HBAR. Your wallet has 0.25 HBAR.");
    expect(gatedText).toContain("Complete the quick check below to send test funds.");
    expect(gatedHtml).toContain("disabled");
  });

  it("renders sent and partially sent outcomes with per-transfer HashScan links and refreshed balances", () => {
    const sentResult: DripResult = {
      status: "sent",
      transfers: [
        { symbol: "HBAR", amount: "20", status: "sent", txHash: TX_HBAR },
        { symbol: "tUSDC", amount: "1000", status: "sent", txHash: TX_USDC },
        { symbol: "tWBTC", amount: "0.01", status: "sent", txHash: TX_WBTC },
      ],
    };
    const sentHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: HEDERA_WITH_DRIP,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        result: sentResult,
        walletBalanceSummary: "20 HBAR · 1000 tUSDC · 0.01 tWBTC",
        onRequestDrip: noop,
      }),
    );
    const sentText = stripTags(sentHtml);
    expect(sentHtml).toContain('data-faucet-state="sent"');
    expect(sentText).toContain("Test funds sent.");
    expect(sentText).toContain("20 HBAR arrived");
    expect(sentText).toContain("1,000 tUSDC arrived");
    expect(sentText).toContain("0.01 tWBTC arrived");
    expect(sentText).toContain("Wallet balance now: 20 HBAR · 1000 tUSDC · 0.01 tWBTC");
    expect(sentHtml).toContain(`https://hashscan.io/testnet/tx/${TX_HBAR}`);
    expect(sentHtml).toContain(`https://hashscan.io/testnet/tx/${TX_USDC}`);
    expect(sentHtml).toContain(`https://hashscan.io/testnet/tx/${TX_WBTC}`);

    const partialResult: DripResult = {
      status: "partial",
      transfers: [
        { symbol: "HBAR", amount: "20", status: "sent", txHash: TX_HBAR },
        { symbol: "tUSDC", amount: "1000", status: "failed", error: "Nonce busy" },
      ],
    };
    const partialHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: HEDERA_WITH_DRIP,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        result: partialResult,
        onRequestDrip: noop,
      }),
    );
    const partialText = stripTags(partialHtml);
    expect(partialHtml).toContain('data-faucet-state="partial"');
    expect(partialText).toContain("Partially sent");
    expect(partialText).toContain("20 HBAR arrived");
    expect(partialText).toContain("1,000 tUSDC did not arrive · Nonce busy");
    expect(partialHtml).toContain(`https://hashscan.io/testnet/tx/${TX_HBAR}`);
  });

  it("renders cooldown, paused, and failed drip states honestly", () => {
    const cooldownHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: HEDERA_WITH_DRIP,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus({ status: "cooldown", nextEligibleAt: 1_800_086_400n }),
        onRequestDrip: noop,
      }),
    );
    expect(cooldownHtml).toContain('data-faucet-state="cooldown"');
    expect(stripTags(cooldownHtml)).toContain("Come back after Jan 16, 2027 · 08:00 UTC.");
    expect(cooldownHtml).toContain("disabled");

    const pausedHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: HEDERA_WITH_DRIP,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus({ status: "paused", message: "Refilling treasury." }),
        onRequestDrip: noop,
      }),
    );
    expect(pausedHtml).toContain('data-faucet-state="paused"');
    expect(stripTags(pausedHtml)).toContain("Drip paused");
    expect(stripTags(pausedHtml)).toContain("Refilling treasury.");

    const failedHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: HEDERA_WITH_DRIP,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        result: { status: "failed", transfers: [], message: "Verification check expired." },
        onRequestDrip: noop,
      }),
    );
    expect(stripTags(failedHtml)).toContain("Verification check expired.");
  });
});

describe("FaucetCardView secondary self-claim fallback and guardrails", () => {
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

  it("frames contract claim() as a secondary self-claim fallback and shows Base Sepolia gas link only on Base Sepolia", () => {
    const hederaHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        onChain: true,
        status: sampleStatus(),
        txState: { status: "idle" },
        onClaim: noop,
      }),
    );
    const hederaText = stripTags(hederaHtml);
    expect(hederaText).toContain("Claim test tokens yourself");
    expect(hederaText).toContain("Already have gas? Claim test tokens directly from the faucet contract.");
    expect(hederaText).toContain("Claim test tokens");
    expect(hederaHtml).not.toMatch(/portal\.hedera\.com/i);
    expect(hederaHtml).not.toMatch(/\bHBAR\b/i);
    expect(hederaHtml).not.toContain(BASE_SEPOLIA_GAS_FAUCET_URL);

    const baseWithFaucet = { ...baseSepoliaConfig, faucet: BASE_FAUCET };
    const baseHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: baseWithFaucet,
        account: ACCOUNT,
        onChain: true,
        status: sampleStatus({ faucet: BASE_FAUCET }),
        txState: { status: "idle" },
        onClaim: noop,
      }),
    );
    expect(baseHtml).toContain(`href="${BASE_SEPOLIA_GAS_FAUCET_URL}"`);
    expect(stripTags(baseHtml)).toContain("Need test ETH for network fees?");
    expect(stripTags(baseHtml)).toContain("Base Sepolia faucet");
  });

  it("renders wallet not connected, wrong chain, cooldown, empty, paused, and explorer tx links honestly", () => {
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
    expect(stripTags(disconnectedHtml)).toContain("Connect your wallet to claim test tokens.");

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
    expect(stripTags(wrongChainHtml)).toContain(`Use ${hederaTestnetConfig.name}`);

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
    expect(stripTags(cooldownHtml)).toContain("Come back after Jan 16, 2027 · 08:00 UTC.");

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
    expect(stripTags(confirmedBase)).toContain("View on BaseScan");
    expect(confirmedBase).toContain(`https://sepolia.basescan.org/tx/${TX_HASH}`);
  });

  it("mounts inline faucetSlot inside DepositForm when wallet has zero primary deposit tokens", () => {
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
    expect(zeroBalanceHtml).toContain("faucet-card--inline");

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

  it("exposes /faucet in routes and header, allows Turnstile in CSP without npm deps, and keeps CSS token-pure", () => {
    expect(SCREENS.some((s) => s.path === "/faucet")).toBe(true);

    const appShell = readFileSync(path.join(WEB_SRC, "components/AppShell.tsx"), "utf8");
    expect(appShell).toContain('href="/faucet"');
    expect(appShell).toContain('"/faucet"');

    const headers = readFileSync(path.join(WEB_DIR, "public/_headers"), "utf8");
    expect(headers).toContain("https://challenges.cloudflare.com");

    const pkg = readFileSync(path.join(WEB_DIR, "package.json"), "utf8");
    expect(pkg).not.toMatch(/turnstile/i);

    const layout = readFileSync(path.join(WEB_SRC, "app/layout.tsx"), "utf8");
    expect(layout).not.toContain("challenges.cloudflare.com");

    const turnstileSrc = readFileSync(path.join(WEB_SRC, "components/TurnstileWidget.tsx"), "utf8");
    expect(turnstileSrc).toContain(TURNSTILE_SCRIPT_URL);

    const css = readFileSync(path.join(WEB_SRC, "styles/game.css"), "utf8");
    const start = css.indexOf("Testnet Faucet Card (.faucet-*)");
    expect(start).toBeGreaterThan(-1);
    const added = css.slice(start);
    expect(added).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(added).not.toMatch(/\brgba?\s*\(/i);
    expect(added).not.toMatch(/\bbox-shadow\s*:/i);
  });
});
