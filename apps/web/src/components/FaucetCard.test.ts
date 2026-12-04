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
import { TURNSTILE_DRIP_ACTION, TURNSTILE_SCRIPT_URL } from "@/components/TurnstileWidget";
import { baseConfig, baseSepoliaConfig, hederaConfig, hederaTestnetConfig } from "@/config/chains";
import { SCREENS } from "@/config/routes";
import { BASE_SEPOLIA_GAS_FAUCET_URL, type DripPostResult, type DripRecord, type DripStatus } from "@/lib/drip";
import { faucetAddress, type FaucetPayout, type FaucetStatus } from "@/lib/faucet";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const WEB_DIR = path.join(REPO_ROOT, "apps/web");
const WEB_SRC = path.join(WEB_DIR, "src");

const ACCOUNT = "0x1111111111111111111111111111111111111111" as Address;
const OTHER_ADDR = "0x6b78579c70ea83507a79fc7c8ca881c7ac19272F"; // mixed-case non-checksummed on purpose
const VAULT = "0x2222222222222222222222222222222222222222" as Address;
const BASE_FAUCET = "0xac2531C63a6745Bce6A65Ca20DFe1A64565d6EE4" as Address;
const BASE_TUSDC = "0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4" as Address;
const BASE_TWBTC = "0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5" as Address;
const TX_HASH = "0x3333333333333333333333333333333333333333333333333333333333333333" as Hex;
const TX_HBAR = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Hex;
const TX_USDC = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Hex;
const TX_WBTC = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as Hex;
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

function sampleDripStatus(overrides: Partial<DripStatus> = {}): DripStatus {
  return {
    enabled: true,
    chainId: 296,
    cooldownSeconds: DAY,
    turnstileSiteKey: "0x4AAAAAAGgHKDL-IhJcRN-d",
    amounts: [
      { asset: "HBAR", amount: "20", rawAmount: "20000000000000000000", decimals: 18 },
      { asset: "tUSDC", contract: tUSDC.address, amount: "1000", rawAmount: "1000000000", decimals: 6 },
      { asset: "tWBTC", contract: tWBTC.address, amount: "0.01", rawAmount: "1000000", decimals: 8 },
    ],
    eligible: true,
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

  it("enriches Base Sepolia faucet tokens from on-chain ERC-20 metadata even when disconnected", async () => {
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
          return BASE_TUSDC;
        case "tokenB":
          return BASE_TWBTC;
        case "amountA":
          return 1_000_000_000n;
        case "amountB":
          return 1_000_000n;
        case "balanceOf":
          return 1_000_000_000_000n;
        case "symbol":
          return req.address === BASE_TUSDC ? "tUSDC" : "tWBTC";
        case "decimals":
          return req.address === BASE_TUSDC ? 6 : 8;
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
      "Get 1,000 tUSDC and 0.01 tWBTC to try Frog Farm. Once a day.",
    );
  });
});

describe("DripCardView primary address-input flow (PR #70 contract)", () => {
  it("renders nothing when drip is unconfigured or on mainnets", () => {
    for (const chain of [
      { ...hederaTestnetConfig, drip: undefined },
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
        config: hederaTestnetConfig,
        addressInput: "",
        onAddressChange: noop,
        status: sampleDripStatus({ eligible: undefined }),
        onRequestDrip: noop,
      }),
    );
    expect(emptyHtml).toContain('data-faucet-mode="drip"');
    expect(emptyHtml).toContain('data-faucet-state="needs-address"');
    expect(stripTags(emptyHtml)).toContain("Wallet address");
    expect(stripTags(emptyHtml)).toContain("Send test funds");
    expect(stripTags(emptyHtml)).toContain("Enter a 0x wallet address to receive test funds.");

    const invalidHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: "0x1234",
        onAddressChange: noop,
        status: sampleDripStatus({ eligible: undefined }),
        onRequestDrip: noop,
      }),
    );
    expect(invalidHtml).toContain('data-faucet-state="invalid-address"');
    expect(stripTags(invalidHtml)).toContain("Enter a valid 0x wallet address, 42 characters.");

    const pastedReadyHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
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

    const gatedHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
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

  it("renders 202 pending, 200 confirmed, and partial outcomes with HashScan links and refreshed balances", () => {
    const pendingDrip: DripRecord = {
      id: "drip_pending",
      status: "pending",
      transfers: [
        {
          asset: "HBAR",
          amount: "20",
          status: "confirmed",
          txHash: TX_HBAR,
          hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_HBAR}`,
        },
        { asset: "tUSDC", contract: tUSDC.address, amount: "1000", status: "sent", txHash: TX_USDC },
        { asset: "tWBTC", contract: tWBTC.address, amount: "0.01", status: "planned" },
      ],
    };
    const pendingHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        activeDrip: pendingDrip,
        onRequestDrip: noop,
      }),
    );
    expect(pendingHtml).toContain('data-faucet-state="pending"');
    expect(stripTags(pendingHtml)).toContain("Pending");
    expect(stripTags(pendingHtml)).toContain("Transfers are settling on Hedera testnet. Checking status…");
    expect(stripTags(pendingHtml)).toContain("20 HBAR arrived");
    expect(stripTags(pendingHtml)).toContain("1,000 tUSDC sent, confirming");
    expect(stripTags(pendingHtml)).toContain("0.01 tWBTC queued");
    expect(pendingHtml).toContain(`https://hashscan.io/testnet/transaction/${TX_HBAR}`);

    const confirmedDrip: DripRecord = {
      id: "drip_ok",
      status: "confirmed",
      transfers: [
        {
          asset: "HBAR",
          amount: "20",
          status: "confirmed",
          txHash: TX_HBAR,
          hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_HBAR}`,
        },
        {
          asset: "tUSDC",
          contract: tUSDC.address,
          amount: "1000",
          status: "confirmed",
          txHash: TX_USDC,
          hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_USDC}`,
        },
        {
          asset: "tWBTC",
          contract: tWBTC.address,
          amount: "0.01",
          status: "confirmed",
          txHash: TX_WBTC,
          hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_WBTC}`,
        },
      ],
    };
    const confirmedHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        activeDrip: confirmedDrip,
        walletBalanceSummary: "20 HBAR · 1000 tUSDC · 0.01 tWBTC",
        onRequestDrip: noop,
      }),
    );
    const confirmedText = stripTags(confirmedHtml);
    expect(confirmedHtml).toContain('data-faucet-state="confirmed"');
    expect(confirmedText).toContain("Test funds sent.");
    expect(confirmedText).toContain("Wallet balance now: 20 HBAR · 1000 tUSDC · 0.01 tWBTC");
    expect(confirmedHtml).toContain(`https://hashscan.io/testnet/transaction/${TX_HBAR}`);
    expect(confirmedHtml).toContain(`https://hashscan.io/testnet/transaction/${TX_USDC}`);
    expect(confirmedHtml).toContain(`https://hashscan.io/testnet/transaction/${TX_WBTC}`);

    const partialDrip: DripRecord = {
      id: "drip_partial",
      status: "partial",
      transfers: [
        {
          asset: "HBAR",
          amount: "20",
          status: "confirmed",
          txHash: TX_HBAR,
          hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_HBAR}`,
        },
        { asset: "tUSDC", contract: tUSDC.address, amount: "1000", status: "reverted", txHash: TX_USDC },
      ],
    };
    const partialHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        activeDrip: partialDrip,
        onRequestDrip: noop,
      }),
    );
    expect(partialHtml).toContain('data-faucet-state="partial"');
    expect(stripTags(partialHtml)).toContain("Partially sent");
    expect(stripTags(partialHtml)).toContain("1,000 tUSDC reverted");
  });

  it("renders cooldown, refused address, 502 drip-failed, and 503 paused/low-balance states honestly", () => {
    const cooldownHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus({
          eligible: false,
          eligibleReason: "address-cooldown",
          nextEligibleAt: 1_800_086_400n,
        }),
        onRequestDrip: noop,
      }),
    );
    expect(cooldownHtml).toContain('data-faucet-state="cooldown"');
    expect(stripTags(cooldownHtml)).toContain("Come back after Jan 16, 2027 · 08:00 UTC.");
    expect(cooldownHtml).toContain("disabled");

    const contractRefusedHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus({ eligible: false, eligibleReason: "contract-address" }),
        onRequestDrip: noop,
      }),
    );
    expect(contractRefusedHtml).toContain('data-faucet-state="refused"');
    expect(stripTags(contractRefusedHtml)).toContain("Smart contract addresses cannot receive test funds.");

    const pausedHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus({ enabled: false, reason: "paused" }),
        onRequestDrip: noop,
      }),
    );
    expect(pausedHtml).toContain('data-faucet-state="paused"');
    expect(stripTags(pausedHtml)).toContain("Drip paused");

    const failedPost: DripPostResult = {
      ok: false,
      httpStatus: 502,
      error: "drip-failed",
      message: "The transfers could not be sent and nothing was paid. You can try again.",
    };
    const failedHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        postResult: failedPost,
        onRequestDrip: noop,
      }),
    );
    expect(stripTags(failedHtml)).toContain("The transfers could not be sent and nothing was paid. You can try again.");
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
    const baseWithFaucet = { ...baseSepoliaConfig, faucet: BASE_FAUCET };
    const basePayouts: readonly [FaucetPayout, FaucetPayout] = [
      {
        token: BASE_TUSDC,
        amount: 1_000_000_000n,
        balance: 1_000_000_000_000n,
        info: { address: BASE_TUSDC, symbol: "tUSDC", name: "Test USD Coin", decimals: 6, kind: "test" },
      },
      {
        token: BASE_TWBTC,
        amount: 1_000_000n,
        balance: 1_000_000_000n,
        info: { address: BASE_TWBTC, symbol: "tWBTC", name: "Test WBTC", decimals: 8, kind: "test" },
      },
    ];
    const baseHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: baseWithFaucet,
        account: ACCOUNT,
        onChain: true,
        status: sampleStatus({ faucet: BASE_FAUCET, payouts: basePayouts }),
        txState: { status: "confirmed", hash: TX_HASH },
        onClaim: noop,
      }),
    );
    const baseText = stripTags(baseHtml);
    expect(baseText).toContain("Claim test tokens yourself");
    expect(baseText).toContain("Already have gas? Claim test tokens directly from the faucet contract.");
    expect(baseText).toContain("Get 1,000 tUSDC and 0.01 tWBTC to try Frog Farm. Once a day.");
    expect(baseHtml).toContain(`href="${BASE_SEPOLIA_GAS_FAUCET_URL}"`);
    expect(baseText).toContain("View on BaseScan");
    expect(baseHtml).toContain(`https://sepolia.basescan.org/tx/${TX_HASH}`);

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
    expect(hederaHtml).not.toContain(BASE_SEPOLIA_GAS_FAUCET_URL);
    expect(hederaHtml).not.toMatch(/portal\.hedera\.com/i);
  });

  it("mounts inline faucetSlot inside DepositForm when wallet needs tokens or when forceFaucetSlot is set for low gas", () => {
    const slot = createElement(DripCardView, {
      config: hederaTestnetConfig,
      addressInput: ACCOUNT,
      onAddressChange: noop,
      status: sampleDripStatus(),
      onRequestDrip: noop,
      variant: "inline",
    });

    const lowGasFundedTokensHtml = renderToStaticMarkup(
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
        forceFaucetSlot: true,
      }),
    );
    expect(lowGasFundedTokensHtml).toContain("faucet-card--inline");

    const [sepoliaUsdc] = baseSepoliaConfig.tokens;
    expect(
      needsDepositTokens(
        baseSepoliaConfig,
        [{ address: sepoliaUsdc.address, symbol: sepoliaUsdc.symbol, decimals: 6, allowed: true, walletBalance: 0n }],
        ACCOUNT,
      ),
    ).toBe(true);
  });

  it("exposes /faucet in routes and header, wires Turnstile data-action='drip' without npm deps, and keeps CSS token-pure", () => {
    expect(SCREENS.some((s) => s.path === "/faucet")).toBe(true);
    expect(TURNSTILE_DRIP_ACTION).toBe("drip");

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
    expect(turnstileSrc).toContain("data-action={action}");

    const css = readFileSync(path.join(WEB_SRC, "styles/game.css"), "utf8");
    const start = css.indexOf("Testnet Faucet Card (.faucet-*)");
    expect(start).toBeGreaterThan(-1);
    const added = css.slice(start);
    expect(added).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(added).not.toMatch(/\brgba?\s*\(/i);
    expect(added).not.toMatch(/\bbox-shadow\s*:/i);
  });
});
