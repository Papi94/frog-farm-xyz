import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { encodeErrorResult, RawContractError, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { describe, expect, it, vi } from "vitest";
import { testnetFaucetAbi } from "@/abi";
import { WalletDialogTestFundsSection, isAlwaysOpenRoute } from "@/components/AppShell";
import { DepositForm, needsDepositTokens } from "@/components/DepositForm";
import {
  DripCardView,
  FaucetCardView,
  MAX_DRIP_POLL_DURATION_MS,
  MAX_PENDING_POLL_ATTEMPTS,
  MAX_UNKNOWN_POLL_ATTEMPTS,
  cooldownRefetchIntervalMs,
  dripPollKind,
  dripStatusPollIntervalMs,
  explorerLabel,
  formatCooldownTime,
  formatFaucetOffer,
  formatPayoutLabel,
  isDripPollExhausted,
  readEnrichedFaucetStatus,
  resolveActiveSessionPost,
  sanitizeTokenSymbol,
  shouldShowDripTurnstile,
  submitFaucetClaim,
  transferExplorerLinks,
} from "@/components/FaucetCard";
import { TURNSTILE_DRIP_ACTION, TurnstileWidget } from "@/components/TurnstileWidget";
import { baseConfig, baseSepoliaConfig, hederaConfig, hederaTestnetConfig } from "@/config/chains";
import { SCREENS } from "@/config/routes";
import { BASE_SEPOLIA_GAS_FAUCET_URL, type DripPostResult, type DripRecord, type DripStatus } from "@/lib/drip";
import { faucetAddress, type FaucetPayout, type FaucetStatus } from "@/lib/faucet";
import { EmptyMeadowStage } from "@/screens/FarmMapScreen";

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
const ONE_GAS = 10n ** 15n;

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
    const baseWithFaucet = { ...baseSepoliaConfig, faucet: BASE_FAUCET, tokens: [] };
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

  it("sanitizes enriched on-chain symbols against copy and no-gas rules and falls back cleanly", async () => {
    expect(sanitizeTokenSymbol(" tUSDC ")).toBe("tUSDC");
    expect(sanitizeTokenSymbol("USDC.e")).toBe("USDC.e");
    expect(sanitizeTokenSymbol("ETH (test)")).toBeUndefined();
    expect(sanitizeTokenSymbol("tUSDC — fake")).toBeUndefined();
    expect(sanitizeTokenSymbol("ETH")).toBeUndefined();
    expect(sanitizeTokenSymbol("HBAR")).toBeUndefined();
    expect(sanitizeTokenSymbol("bad symbol")).toBeUndefined();

    const baseWithFaucet = { ...baseSepoliaConfig, faucet: BASE_FAUCET, tokens: [] };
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
          return req.address === BASE_TUSDC ? "ETH (test)" : "tWBTC — dash";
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
    expect(status.payouts[0].info?.symbol).toBe("0x3d69…72C4");
    expect(status.payouts[1].info?.symbol).toBe("0xa69F…F6B5");
    const offer = formatFaucetOffer(status.payouts, status.cooldownSeconds);
    expect(offer).toBe("Get 1,000 0x3d69…72C4 and 0.01 0xa69F…F6B5 to try Frog Farm. Once a day.");
    expect(offer).not.toMatch(/[()—–]/);
    expect(offer).not.toMatch(/\bETH\b/);
  });

  it("computes bounded cooldown-expiry refetch intervals so open pages unlock past nextClaimAt", () => {
    const nowSec = 1_800_000_000;
    const nowMs = nowSec * 1000;
    expect(cooldownRefetchIntervalMs(undefined, nowMs)).toBe(false);
    expect(cooldownRefetchIntervalMs(0n, nowMs)).toBe(false);
    // 15 s remaining -> wake 1 s after nextClaimAt (16 s)
    expect(cooldownRefetchIntervalMs(BigInt(nowSec + 15), nowMs)).toBe(16_000);
    // 20 h remaining -> capped at 60 s
    expect(cooldownRefetchIntervalMs(BigInt(nowSec + 72_000), nowMs)).toBe(60_000);
    // Just past nextClaimAt (within 5 s clock-skew grace) -> refetch promptly in 1 s
    expect(cooldownRefetchIntervalMs(BigInt(nowSec - 5), nowMs)).toBe(1_000);
    // Well past nextClaimAt while server still reports cooldown -> back off smoothly up to 60 s
    expect(cooldownRefetchIntervalMs(BigInt(nowSec - 30), nowMs)).toBe(30_000);
    expect(cooldownRefetchIntervalMs(BigInt(nowSec - 180), nowMs)).toBe(60_000);
  });
});

describe("submitFaucetClaim (FaucetCardSession.handleClaim) and unconfirmed guard", () => {
  it("passes exact call.chainId and call.to to sendTransaction and refetches on confirmed", async () => {
    const baseWithFaucet = { ...baseSepoliaConfig, faucet: BASE_FAUCET };
    const simulateCall = vi.fn(async () => undefined);
    const sendTx = vi.fn(async () => TX_HASH);
    const refetchStatus = vi.fn(async () => undefined);
    const onClaimed = vi.fn();
    const onCancelled = vi.fn();
    const onError = vi.fn();
    const resetTx = vi.fn();

    const outcome = await submitFaucetClaim({
      config: baseWithFaucet,
      account: ACCOUNT,
      onChain: true,
      nativeBalance: ONE_GAS,
      txState: { status: "idle" },
      runTx: async (chainId, send) => {
        expect(chainId).toBe(baseWithFaucet.id);
        const hash = await send();
        return { kind: "confirmed", hash, receipt: {} as TransactionReceipt };
      },
      getWalletConnection: () => ({ chainId: baseWithFaucet.id, address: ACCOUNT }),
      simulateCall,
      sendTx,
      refetchStatus,
      resetTx,
      onClaimed,
      onCancelled,
      onError,
    });

    expect(outcome).toMatchObject({ kind: "confirmed", hash: TX_HASH });
    expect(simulateCall).toHaveBeenCalledWith(
      expect.objectContaining({ account: ACCOUNT, to: BASE_FAUCET, value: 0n }),
    );
    expect(sendTx).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 84532, account: ACCOUNT, to: BASE_FAUCET }),
    );
    expect(refetchStatus).toHaveBeenCalledTimes(1);
    expect(onClaimed).toHaveBeenCalledTimes(1);
    expect(onCancelled).not.toHaveBeenCalled();
  });

  it("blocks duplicate submissions while unconfirmed and renders Checking receipt instead of Ready", async () => {
    const simulateCall = vi.fn(async () => undefined);
    const sendTx = vi.fn(async () => TX_HASH);
    const refetchStatus = vi.fn(async () => undefined);

    const blocked = await submitFaucetClaim({
      config: hederaTestnetConfig,
      account: ACCOUNT,
      onChain: true,
      nativeBalance: ONE_GAS,
      txState: { status: "unconfirmed", hash: TX_HASH, error: "timeout" },
      runTx: vi.fn(),
      getWalletConnection: () => ({ chainId: hederaTestnetConfig.id, address: ACCOUNT }),
      simulateCall,
      sendTx,
      refetchStatus,
      resetTx: vi.fn(),
      onCancelled: vi.fn(),
      onError: vi.fn(),
    });
    expect(blocked).toBe("blocked");
    expect(simulateCall).not.toHaveBeenCalled();
    expect(sendTx).not.toHaveBeenCalled();

    const unconfirmedHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        onChain: true,
        nativeBalance: ONE_GAS,
        status: sampleStatus({ state: { status: "ready" } }),
        txState: { status: "unconfirmed", hash: TX_HASH, error: "timeout" },
        onClaim: noop,
        onRetry: noop,
      }),
    );
    const text = stripTags(unconfirmedHtml);
    expect(unconfirmedHtml).toContain('data-faucet-state="unconfirmed"');
    expect(text).toContain("Checking receipt");
    expect(text).not.toContain("Ready");
    expect(text).toContain("Waiting for receipt…");
    expect(text).toContain("Your last claim is still waiting for confirmation.");
    expect(text).toContain("Check status");
    expect(unconfirmedHtml).toContain("disabled");
  });

  it("refetches status after a failed simulation (e.g. ClaimTooSoon) so cooldown updates immediately", async () => {
    const revertHex = encodeErrorResult({
      abi: testnetFaucetAbi,
      errorName: "ClaimTooSoon",
      args: [1_800_086_400n],
    });
    const refetchStatus = vi.fn(async () => undefined);
    let capturedError: string | undefined;

    const outcome = await submitFaucetClaim({
      config: hederaTestnetConfig,
      account: ACCOUNT,
      onChain: true,
      nativeBalance: ONE_GAS,
      txState: { status: "idle" },
      runTx: async (_chainId, send) => {
        try {
          await send();
        } catch (err) {
          capturedError = err instanceof Error ? err.message : String(err);
        }
        return { kind: "not-sent" };
      },
      getWalletConnection: () => ({ chainId: hederaTestnetConfig.id, address: ACCOUNT }),
      simulateCall: async () => {
        throw new RawContractError({ data: revertHex });
      },
      sendTx: vi.fn(),
      refetchStatus,
      resetTx: vi.fn(),
      onCancelled: vi.fn(),
      onError: vi.fn(),
    });

    expect(outcome).toEqual({ kind: "not-sent" });
    expect(capturedError).toContain("already claimed test tokens");
    expect(refetchStatus).toHaveBeenCalledTimes(1);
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
        {
          asset: "tWBTC",
          contract: tWBTC.address,
          amount: "0.01",
          status: "unknown",
          txHash: TX_WBTC,
          hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_WBTC}`,
        },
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
    expect(stripTags(partialHtml)).toContain("0.01 tWBTC still confirming, check the explorer");
    expect(partialHtml).toContain(`https://hashscan.io/testnet/transaction/${TX_WBTC}`);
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

    const revertedPost: DripPostResult = {
      ok: false,
      httpStatus: 502,
      error: "drip-reverted",
      message: "The transfers reverted on-chain and nothing was paid. Come back after Jan 16, 2027 · 08:00 UTC.",
      nextEligibleAt: 1_800_086_400n,
      drip: {
        id: "drip_rev",
        status: "reverted",
        transfers: [
          {
            asset: "HBAR",
            amount: "20",
            status: "reverted",
            txHash: TX_HBAR,
            hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_HBAR}`,
          },
        ],
      },
    };
    const revertedHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        postResult: revertedPost,
        onRequestDrip: noop,
      }),
    );
    const revertedText = stripTags(revertedHtml);
    expect(revertedHtml).toContain('data-faucet-state="reverted"');
    expect(revertedText).toContain("In cooldown");
    expect(revertedText).toContain("The transfers reverted on-chain and nothing was paid. Come back after Jan 16, 2027 · 08:00 UTC.");
    expect(revertedText).not.toContain("already received test funds");
    expect(revertedHtml).toContain(`https://hashscan.io/testnet/transaction/${TX_HBAR}`);
    expect(revertedHtml).toContain("disabled");

    const unknownPost: DripPostResult = {
      ok: false,
      httpStatus: 502,
      error: "drip-unknown",
      message: "Your test funds may have arrived. Check the links below. This address is in cooldown until Jan 16, 2027 · 08:00 UTC.",
      nextEligibleAt: 1_800_086_400n,
      drip: {
        id: "drip_unk",
        status: "unknown",
        transfers: [
          {
            asset: "HBAR",
            amount: "20",
            status: "unknown",
            txHash: TX_HBAR,
            hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_HBAR}`,
          },
        ],
      },
    };
    const unknownHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        postResult: unknownPost,
        onRequestDrip: noop,
      }),
    );
    const unknownText = stripTags(unknownHtml);
    expect(unknownHtml).toContain('data-faucet-state="unknown"');
    expect(unknownText).toContain("Checking status");
    expect(unknownText).toContain("Your test funds may have arrived. Check the links below.");
    expect(unknownText).toContain("in cooldown until Jan 16, 2027 · 08:00 UTC.");
    expect(unknownText).toContain("20 HBAR still confirming, check the explorer");
    expect(unknownText).toContain("Checking status automatically for updates…");
    expect(unknownHtml).toContain(`https://hashscan.io/testnet/transaction/${TX_HBAR}`);
    expect(unknownHtml).toContain("disabled");

    // Once polled status.lastDrip reconciles to confirmed, the view upgrades cleanly to Sent
    const reconciledHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus({ eligible: false, eligibleReason: "address-cooldown", nextEligibleAt: 1_800_086_400n }),
        postResult: unknownPost,
        activeDrip: {
          id: "drip_unk",
          status: "confirmed",
          transfers: [
            {
              asset: "HBAR",
              amount: "20",
              status: "confirmed",
              txHash: TX_HBAR,
              hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_HBAR}`,
            },
          ],
        },
        walletBalanceSummary: "20 HBAR",
        onRequestDrip: noop,
      }),
    );
    expect(reconciledHtml).toContain('data-faucet-state="confirmed"');
    expect(stripTags(reconciledHtml)).toContain("Test funds sent.");

    // Poll interval: 15 s after 502 drip-unknown or unknown lastDrip, 5 s while pending, stops once reconciled
    expect(
      dripStatusPollIntervalMs({
        recipientAddress: ACCOUNT,
        sessionPost: unknownPost,
      }),
    ).toBe(15_000);
    expect(
      dripStatusPollIntervalMs({
        recipientAddress: ACCOUNT,
        statusData: sampleDripStatus({ lastDrip: unknownPost.drip }),
      }),
    ).toBe(15_000);
    expect(
      dripStatusPollIntervalMs({
        recipientAddress: ACCOUNT,
        statusData: sampleDripStatus({
          lastDrip: {
            id: "drip_unk",
            status: "partial",
            transfers: [{ asset: "HBAR", amount: "20", status: "unknown", txHash: TX_HBAR }],
          },
        }),
      }),
    ).toBe(15_000);
    expect(
      dripStatusPollIntervalMs({
        recipientAddress: ACCOUNT,
        sessionPost: unknownPost,
        statusData: sampleDripStatus({
          eligible: true,
          lastDrip: { id: "drip_unk", status: "confirmed", transfers: [] },
        }),
      }),
    ).toBe(false);
  });

  it("caps 202 pending and unknown drip polling at 10 minutes or max attempts and renders 'still confirming, check the explorer'", () => {
    const startMs = 1_800_000_000_000;
    const pendingDrip: DripRecord = {
      id: "drip_pending_cap",
      status: "pending",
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
          status: "sent",
          txHash: TX_USDC,
          hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_USDC}`,
        },
        { asset: "tWBTC", contract: tWBTC.address, amount: "0.01", status: "planned" },
      ],
    };
    const pendingPost: DripPostResult = { ok: true, httpStatus: 202, idempotentReplay: false, drip: pendingDrip };
    const unknownPost: DripPostResult = {
      ok: false,
      httpStatus: 502,
      error: "drip-unknown",
      message: "Your test funds may have arrived. Check the links below.",
      drip: {
        id: "drip_unk_cap",
        status: "unknown",
        transfers: [
          {
            asset: "HBAR",
            amount: "20",
            status: "unknown",
            txHash: TX_HBAR,
            hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_HBAR}`,
          },
        ],
      },
    };

    expect(isDripPollExhausted({ pollStartedAtMs: startMs, pollAttempts: 1, maxAttempts: MAX_PENDING_POLL_ATTEMPTS, nowMs: startMs + 60_000 })).toBe(false);
    expect(isDripPollExhausted({ pollStartedAtMs: startMs, pollAttempts: MAX_PENDING_POLL_ATTEMPTS, maxAttempts: MAX_PENDING_POLL_ATTEMPTS, nowMs: startMs + 60_000 })).toBe(true);
    expect(isDripPollExhausted({ pollStartedAtMs: startMs, pollAttempts: 5, maxAttempts: MAX_PENDING_POLL_ATTEMPTS, nowMs: startMs + MAX_DRIP_POLL_DURATION_MS })).toBe(true);

    // Pending (202): polls every 5 s while under both caps, stops at attempt cap OR 10-minute wall-clock cap
    expect(
      dripStatusPollIntervalMs({
        recipientAddress: ACCOUNT,
        sessionPost: pendingPost,
        pollStartedAtMs: startMs,
        pollAttempts: MAX_PENDING_POLL_ATTEMPTS - 1,
        nowMs: startMs + MAX_DRIP_POLL_DURATION_MS - 1_000,
      }),
    ).toBe(5_000);
    expect(
      dripStatusPollIntervalMs({
        recipientAddress: ACCOUNT,
        sessionPost: pendingPost,
        pollStartedAtMs: startMs,
        pollAttempts: MAX_PENDING_POLL_ATTEMPTS,
        nowMs: startMs + 10_000,
      }),
    ).toBe(false);
    expect(
      dripStatusPollIntervalMs({
        recipientAddress: ACCOUNT,
        sessionPost: pendingPost,
        pollStartedAtMs: startMs,
        pollAttempts: 3,
        nowMs: startMs + MAX_DRIP_POLL_DURATION_MS,
      }),
    ).toBe(false);

    // Stops polling as soon as lastDrip reconciles to confirmed with matching id
    expect(
      dripPollKind({
        recipientAddress: ACCOUNT,
        sessionPost: pendingPost,
        statusData: sampleDripStatus({ eligible: true, lastDrip: { id: "drip_pending_cap", status: "confirmed", transfers: [] } }),
      }),
    ).toBeUndefined();

    // Unknown (502 drip-unknown): polls every 15 s under cap, stops at attempt cap OR 10-minute wall-clock cap
    expect(
      dripStatusPollIntervalMs({
        recipientAddress: ACCOUNT,
        sessionPost: unknownPost,
        pollStartedAtMs: startMs,
        pollAttempts: MAX_UNKNOWN_POLL_ATTEMPTS - 1,
        nowMs: startMs + MAX_DRIP_POLL_DURATION_MS - 1_000,
      }),
    ).toBe(15_000);
    expect(
      dripStatusPollIntervalMs({
        recipientAddress: ACCOUNT,
        sessionPost: unknownPost,
        pollStartedAtMs: startMs,
        pollAttempts: MAX_UNKNOWN_POLL_ATTEMPTS,
        nowMs: startMs + 10_000,
      }),
    ).toBe(false);
    expect(
      dripStatusPollIntervalMs({
        recipientAddress: ACCOUNT,
        sessionPost: unknownPost,
        pollStartedAtMs: startMs,
        pollAttempts: 2,
        nowMs: startMs + MAX_DRIP_POLL_DURATION_MS,
      }),
    ).toBe(false);

    // Rendered UI once 202 polling stops: warning badge, explorer fallback copy, tx links, and manual Check status button
    const timedOutPendingHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        activeDrip: pendingDrip,
        pollTimedOut: true,
        onRequestDrip: noop,
        onRetry: noop,
      }),
    );
    const timedOutPendingText = stripTags(timedOutPendingHtml);
    expect(timedOutPendingText).toContain("Still confirming");
    expect(timedOutPendingText).toContain("Transfers are still confirming, check the explorer.");
    expect(timedOutPendingText).toContain("20 HBAR arrived");
    expect(timedOutPendingText).toContain("1,000 tUSDC still confirming, check the explorer");
    expect(timedOutPendingText).toContain("0.01 tWBTC still confirming, check the explorer");
    expect(timedOutPendingText).toContain("Check status");
    expect(timedOutPendingHtml).toContain(`https://hashscan.io/testnet/transaction/${TX_HBAR}`);
    expect(timedOutPendingHtml).toContain(`https://hashscan.io/testnet/transaction/${TX_USDC}`);

    // While manual status check is in flight, button reflects Checking…
    const checkingHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        activeDrip: pendingDrip,
        pollTimedOut: true,
        checkingStatus: true,
        onRequestDrip: noop,
        onRetry: noop,
      }),
    );
    expect(stripTags(checkingHtml)).toContain("Checking…");

    // Rendered UI once unknown polling stops: badge flips to Still confirming, auto-poll notice hides, Check status renders
    const timedOutUnknownHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        postResult: unknownPost,
        pollTimedOut: true,
        onRequestDrip: noop,
        onRetry: noop,
      }),
    );
    const timedOutUnknownText = stripTags(timedOutUnknownHtml);
    expect(timedOutUnknownText).toContain("Still confirming");
    expect(timedOutUnknownText).not.toContain("Checking status automatically for updates…");
    expect(timedOutUnknownText).toContain("Check status");
    expect(timedOutUnknownHtml).toContain(`https://hashscan.io/testnet/transaction/${TX_HBAR}`);
  });

  it("links every entry in transfer.signed when a transfer was re-signed or is unknown", () => {
    const tx1 = "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex;
    const tx2 = "0x2222222222222222222222222222222222222222222222222222222222222222" as Hex;
    const tx3 = "0x3333333333333333333333333333333333333333333333333333333333333333" as Hex;

    const multiSignedTransfer = {
      asset: "HBAR",
      amount: "20",
      status: "unknown" as const,
      txHash: tx3,
      hashscanUrl: `https://hashscan.io/testnet/transaction/${tx3}`,
      signed: [
        { txHash: tx1, hashscanUrl: `https://hashscan.io/testnet/transaction/${tx1}` },
        { txHash: tx2 }, // falls back to chain explorer URL when hashscanUrl omitted
        { txHash: tx3, hashscanUrl: `https://hashscan.io/testnet/transaction/${tx3}` },
      ],
    };

    const resolved = transferExplorerLinks(hederaTestnetConfig, multiSignedTransfer);
    expect(resolved).toHaveLength(3);
    expect(resolved[0].url).toBe(`https://hashscan.io/testnet/transaction/${tx1}`);
    expect(resolved[1].url).toBe(`https://hashscan.io/testnet/tx/${tx2}`);
    expect(resolved[2].url).toBe(`https://hashscan.io/testnet/transaction/${tx3}`);

    const unknownMultiHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        activeDrip: {
          id: "drip_multi_signed",
          status: "unknown",
          transfers: [multiSignedTransfer],
        },
        onRequestDrip: noop,
      }),
    );
    const unknownMultiText = stripTags(unknownMultiHtml);
    expect(unknownMultiHtml).toContain(`href="https://hashscan.io/testnet/transaction/${tx1}"`);
    expect(unknownMultiHtml).toContain(`href="https://hashscan.io/testnet/tx/${tx2}"`);
    expect(unknownMultiHtml).toContain(`href="https://hashscan.io/testnet/transaction/${tx3}"`);
    expect(unknownMultiText).toContain("Tx 1 on HashScan");
    expect(unknownMultiText).toContain("Tx 2 on HashScan");
    expect(unknownMultiText).toContain("Tx 3 on HashScan");

    // Reverted transfer with multiple signed hashes also links every attempt
    const revertedMultiHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus(),
        postResult: {
          ok: false,
          httpStatus: 502,
          error: "drip-reverted",
          message: "The transfers reverted on-chain and nothing was paid.",
          drip: {
            id: "drip_rev_multi",
            status: "reverted",
            transfers: [
              {
                asset: "tUSDC",
                contract: tUSDC.address,
                amount: "1000",
                status: "reverted",
                txHash: tx2,
                hashscanUrl: `https://hashscan.io/testnet/transaction/${tx2}`,
                signed: [
                  { txHash: tx1, hashscanUrl: `https://hashscan.io/testnet/transaction/${tx1}` },
                  { txHash: tx2, hashscanUrl: `https://hashscan.io/testnet/transaction/${tx2}` },
                ],
              },
            ],
          },
        },
        onRequestDrip: noop,
      }),
    );
    expect(revertedMultiHtml).toContain(`href="https://hashscan.io/testnet/transaction/${tx1}"`);
    expect(revertedMultiHtml).toContain(`href="https://hashscan.io/testnet/transaction/${tx2}"`);
    expect(stripTags(revertedMultiHtml)).toContain("Tx 1 on HashScan");
    expect(stripTags(revertedMultiHtml)).toContain("Tx 2 on HashScan");
  });

  it("hides Turnstile on reverted drips, renders Unavailable on malformed status errors, and clears stale POST errors when status unlocks", () => {
    const siteKey = "0x4AAAAAAGgHKDL-IhJcRN-d";
    const readyStatus = sampleDripStatus();
    const revertedPost: DripPostResult = {
      ok: false,
      httpStatus: 502,
      error: "drip-reverted",
      message: "The transfers reverted on-chain and nothing was paid.",
      nextEligibleAt: 1_800_086_400n,
      drip: { id: "drip_rev_ts", status: "reverted", transfers: [] },
    };
    const cooldownPost: DripPostResult = {
      ok: false,
      httpStatus: 429,
      error: "address-cooldown",
      message: "Come back after Jan 16, 2027 · 08:00 UTC.",
      nextEligibleAt: 1_800_086_400n,
    };
    const pausedPost: DripPostResult = {
      ok: false,
      httpStatus: 503,
      error: "paused",
      message: "The test funds drip is paused right now.",
    };

    // Turnstile mounts for an eligible ready state, but NEVER mounts for a reverted drip or errored/missing status
    expect(
      shouldShowDripTurnstile({ siteKey, statusData: readyStatus, recipientAddress: ACCOUNT }),
    ).toBe(true);
    expect(
      shouldShowDripTurnstile({
        siteKey,
        statusData: readyStatus,
        sessionPost: revertedPost,
        recipientAddress: ACCOUNT,
      }),
    ).toBe(false);
    expect(
      shouldShowDripTurnstile({
        siteKey,
        statusData: readyStatus,
        activeDrip: { id: "drip_rev_ts", status: "reverted", transfers: [] },
        recipientAddress: ACCOUNT,
      }),
    ).toBe(false);
    expect(
      shouldShowDripTurnstile({ siteKey, statusData: undefined, recipientAddress: ACCOUNT }),
    ).toBe(false);

    // Stale cooldown / reverted / paused POST error clears once a fresher status refetch says enabled + eligible
    const t0 = 1_800_000_000_000;
    expect(
      resolveActiveSessionPost({
        postState: { recipient: ACCOUNT, result: revertedPost, startedAtMs: t0 },
        recipientAddress: ACCOUNT,
        statusData: sampleDripStatus({ eligible: false, eligibleReason: "address-cooldown" }),
        statusUpdatedAtMs: t0 + 1_000,
      }),
    ).toBe(revertedPost);
    expect(
      resolveActiveSessionPost({
        postState: { recipient: ACCOUNT, result: revertedPost, startedAtMs: t0 },
        recipientAddress: ACCOUNT,
        statusData: readyStatus,
        statusUpdatedAtMs: t0 + 86_401_000,
      }),
    ).toBeUndefined();
    expect(
      resolveActiveSessionPost({
        postState: { recipient: ACCOUNT, result: cooldownPost, startedAtMs: t0 },
        recipientAddress: ACCOUNT,
        statusData: readyStatus,
        statusUpdatedAtMs: t0 + 86_401_000,
      }),
    ).toBeUndefined();
    expect(
      resolveActiveSessionPost({
        postState: { recipient: ACCOUNT, result: pausedPost, startedAtMs: t0 },
        recipientAddress: ACCOUNT,
        statusData: readyStatus,
        statusUpdatedAtMs: t0 + 5_000,
      }),
    ).toBeUndefined();

    // drip-unknown does NOT clear if status omits lastDrip; clears only once a present lastDrip is reconciled
    const unknownPost: DripPostResult = {
      ok: false,
      httpStatus: 502,
      error: "drip-unknown",
      message: "Your test funds may have arrived. Check the links below.",
      drip: { id: "drip_unk_guard", status: "unknown", transfers: [] },
    };
    expect(
      resolveActiveSessionPost({
        postState: { recipient: ACCOUNT, result: unknownPost, startedAtMs: t0 },
        recipientAddress: ACCOUNT,
        statusData: sampleDripStatus({ lastDrip: undefined }),
        statusUpdatedAtMs: t0 + 5_000,
      }),
    ).toBe(unknownPost);
    expect(
      resolveActiveSessionPost({
        postState: { recipient: ACCOUNT, result: unknownPost, startedAtMs: t0 },
        recipientAddress: ACCOUNT,
        statusData: sampleDripStatus({ lastDrip: { id: "drip_unk_guard", status: "confirmed", transfers: [] } }),
        statusUpdatedAtMs: t0 + 86_401_000,
      }),
    ).toBeUndefined();

    // Malformed / failed status read renders Unavailable (NEVER Ready) and Try again instead of an enabled submit button
    const malformedErrorHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: undefined,
        readError: "Drip status response is missing enabled status.",
        onRequestDrip: noop,
        onRetry: noop,
      }),
    );
    const malformedErrorText = stripTags(malformedErrorHtml);
    expect(malformedErrorHtml).toContain('data-faucet-state="error"');
    expect(malformedErrorText).toContain("Unavailable");
    expect(malformedErrorText).not.toContain("Ready");
    expect(malformedErrorText).toContain("Try again");
    expect(malformedErrorText).not.toContain("Send test funds");

    // Even if a status object somehow lacks eligible for a valid address, badge is Unavailable and submit stays disabled
    const missingEligibleHtml = renderToStaticMarkup(
      createElement(DripCardView, {
        config: hederaTestnetConfig,
        addressInput: ACCOUNT,
        onAddressChange: noop,
        status: sampleDripStatus({ eligible: undefined }),
        onRequestDrip: noop,
      }),
    );
    expect(stripTags(missingEligibleHtml)).toContain("Unavailable");
    expect(stripTags(missingEligibleHtml)).not.toContain("Ready");
    expect(missingEligibleHtml).toContain("disabled");
  });
});

describe("FaucetCardView secondary self-claim fallback and guardrails", () => {
  it("renders nothing on mainnets or testnets without a configured faucet address", () => {
    expect(faucetAddress(baseSepoliaConfig)).toBe(BASE_FAUCET);
    for (const chain of [
      baseConfig,
      hederaConfig,
      { ...baseSepoliaConfig, faucet: undefined },
      { ...hederaConfig, faucet: HEDERA_FAUCET },
    ]) {
      const html = renderToStaticMarkup(
        createElement(FaucetCardView, {
          config: chain,
          account: ACCOUNT,
          onChain: true,
          nativeBalance: ONE_GAS,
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
        nativeBalance: ONE_GAS,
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
        nativeBalance: ONE_GAS,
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

  it("keeps Home free of front-door faucet cards across connected and disconnected states", () => {
    const emptyDisconnectedHtml = renderToStaticMarkup(
      createElement(EmptyMeadowStage, {
        account: undefined,
        config: hederaTestnetConfig,
        liveChains: [hederaTestnetConfig, baseSepoliaConfig],
        onConnect: noop,
        onPlant: noop,
        onFence: noop,
        onSwitchLive: noop,
      }),
    );
    expect(emptyDisconnectedHtml).not.toContain('data-faucet-mode="drip"');
    expect(emptyDisconnectedHtml).not.toContain('data-faucet-mode="contract"');
    expect(stripTags(emptyDisconnectedHtml)).toContain("Connect wallet");

    const emptyConnectedHtml = renderToStaticMarkup(
      createElement(EmptyMeadowStage, {
        account: ACCOUNT,
        config: hederaTestnetConfig,
        liveChains: [hederaTestnetConfig, baseSepoliaConfig],
        onConnect: noop,
        onPlant: noop,
        onFence: noop,
        onSwitchLive: noop,
      }),
    );
    expect(emptyConnectedHtml).not.toContain('data-faucet-mode="drip"');
    expect(emptyConnectedHtml).not.toContain('data-faucet-mode="contract"');
  });

  it("keeps /faucet route open for direct links, puts Get test funds in the wallet menu on testnets only, and enforces zero-gas + CSP/CSS invariants", async () => {
    expect(SCREENS.some((s) => s.path === "/faucet")).toBe(true);
    expect(isAlwaysOpenRoute("/faucet")).toBe(true);
    expect(isAlwaysOpenRoute("/faucet/")).toBe(true);
    expect(TURNSTILE_DRIP_ACTION).toBe("drip");

    const hederaMenuHtml = renderToStaticMarkup(
      createElement(WalletDialogTestFundsSection, { config: hederaTestnetConfig, onOpenTestFunds: noop }),
    );
    expect(hederaMenuHtml).toContain('data-wallet-menu-test-funds="available"');
    expect(stripTags(hederaMenuHtml)).toContain("Get test funds");
    expect(stripTags(hederaMenuHtml)).toContain("Testnet · no real value");

    const baseSepoliaMenuHtml = renderToStaticMarkup(
      createElement(WalletDialogTestFundsSection, { config: baseSepoliaConfig, onOpenTestFunds: noop }),
    );
    expect(baseSepoliaMenuHtml).toContain('data-wallet-menu-test-funds="available"');
    expect(stripTags(baseSepoliaMenuHtml)).toContain("Get test funds");

    for (const hiddenChain of [{ ...baseSepoliaConfig, faucet: undefined }, baseConfig, hederaConfig]) {
      expect(
        renderToStaticMarkup(createElement(WalletDialogTestFundsSection, { config: hiddenChain, onOpenTestFunds: noop })),
        hiddenChain.name,
      ).toBe("");
    }

    // Zero-gas guard: the Base Sepolia contract faucet keeps Claim and the network switch off when native gas is zero
    // or not yet known, and submitFaucetClaim fails closed before any wallet request in both cases.
    for (const [nativeBalance, expectedState, expectedLine] of [
      [0n, "zero-gas", "Get test ETH for network fees first. Claim stays off until your wallet has ETH."],
      [undefined, "checking-gas", "Checking your ETH balance on Base Sepolia before you can claim."],
    ] as const) {
      for (const onChain of [true, false]) {
        const html = renderToStaticMarkup(
          createElement(FaucetCardView, {
            config: baseSepoliaConfig,
            account: ACCOUNT,
            onChain,
            nativeBalance,
            status: sampleStatus(),
            txState: { status: "idle" },
            onClaim: noop,
            onSwitchChain: noop,
          }),
        );
        expect(html).toContain(`data-faucet-state="${expectedState}"`);
        expect(html).toMatch(/<button[^>]*disabled[^>]*>.*?Claim test tokens<\/button>/);
        expect(stripTags(html)).toContain(expectedLine);
        // No chain-switch button: the only enabled-looking control would be "Use Base Sepolia".
        expect(html).not.toMatch(/<button[^>]*>\s*Use Base Sepolia\s*<\/button>/);
        expect(html.match(/<button/g)?.length).toBe(1);
      }

      const runTx = vi.fn();
      const sendTx = vi.fn();
      const simulateCall = vi.fn();
      const getWalletConnection = vi.fn(() => ({ chainId: baseSepoliaConfig.id, address: ACCOUNT }));
      const blocked = await submitFaucetClaim({
        config: baseSepoliaConfig,
        account: ACCOUNT,
        onChain: true,
        nativeBalance,
        txState: { status: "idle" },
        statusData: sampleStatus(),
        runTx,
        getWalletConnection,
        simulateCall,
        sendTx,
        refetchStatus: vi.fn(),
        resetTx: noop,
        onCancelled: noop,
        onError: noop,
      });
      expect(blocked).toBe("blocked");
      expect(runTx).not.toHaveBeenCalled();
      expect(getWalletConnection).not.toHaveBeenCalled();
      expect(simulateCall).not.toHaveBeenCalled();
      expect(sendTx).not.toHaveBeenCalled();
    }

    const turnstileHtml = renderToStaticMarkup(
      createElement(TurnstileWidget, { siteKey: "0x4AAAAAAGgHKDL-IhJcRN-d", onToken: noop }),
    );
    expect(turnstileHtml).toContain('data-action="drip"');
    expect(turnstileHtml).toContain('data-turnstile-ready="false"');
    expect(stripTags(turnstileHtml)).toContain("Loading verification check…");

    const headers = readFileSync(path.join(WEB_DIR, "public/_headers"), "utf8");
    expect(headers).toContain("https://challenges.cloudflare.com");

    const pkg = readFileSync(path.join(WEB_DIR, "package.json"), "utf8");
    expect(pkg).not.toMatch(/turnstile/i);

    const layout = readFileSync(path.join(WEB_SRC, "app/layout.tsx"), "utf8");
    expect(layout).not.toContain("challenges.cloudflare.com");

    const css = readFileSync(path.join(WEB_SRC, "styles/game.css"), "utf8");
    const start = css.indexOf("Testnet Faucet Card (.faucet-*)");
    expect(start).toBeGreaterThan(-1);
    const added = css.slice(start);
    expect(added).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(added).not.toMatch(/\brgba?\s*\(/i);
    expect(added).not.toMatch(/\bbox-shadow\s*:/i);
  });
});

describe("faucet loading state when disconnected (B6)", () => {
  it("never shows the checking line without a connected wallet", () => {
    const baseWithFaucet = { ...baseSepoliaConfig, faucet: BASE_FAUCET };
    const disconnected = stripTags(
      renderToStaticMarkup(
        createElement(FaucetCardView, {
          config: baseWithFaucet,
          account: undefined,
          onChain: false,
          nativeBalance: undefined,
          loading: true,
          txState: { status: "idle" },
          onClaim: noop,
        }),
      ),
    );
    expect(disconnected).not.toContain("Checking test token faucet");
    const connected = stripTags(
      renderToStaticMarkup(
        createElement(FaucetCardView, {
          config: baseWithFaucet,
          account: ACCOUNT,
          onChain: true,
          nativeBalance: ONE_GAS,
          loading: true,
          txState: { status: "idle" },
          onClaim: noop,
        }),
      ),
    );
    expect(connected).toContain("Checking test token faucet");
  });
});
