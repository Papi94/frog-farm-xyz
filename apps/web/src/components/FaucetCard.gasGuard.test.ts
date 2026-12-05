import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { baseSepoliaConfig, hederaTestnetConfig, type ChainConfig } from "@/config/chains";
import type { DripStatus } from "@/lib/drip";
import type { FaucetPayout, FaucetStatus } from "@/lib/faucet";

// Zero-gas rejection through the real FaucetCard, FaucetCardSession, and useNativeGasBalance on the two surfaces that
// mount the card without the test funds modal: the /faucet screen and the DepositForm inline slot. Wallet calls are
// spies; the native balance comes from the shared react-query cache key the session reads itself.

const ACCOUNT = "0x1111111111111111111111111111111111111111" as Address;
const BASE_FAUCET = "0xac2531C63a6745Bce6A65Ca20DFe1A64565d6EE4" as Address;
const VAULT = "0x2222222222222222222222222222222222222222" as Address;
const DRIP_URL = "https://drip.test.invalid";
const DAY = 86_400n;
const noop = () => {};

const wallet = vi.hoisted(() => ({
  farm: {} as { config: unknown; account?: Address; walletChainId?: number },
  switchChain: vi.fn(),
  sendTransaction: vi.fn(),
  getConnection: vi.fn(() => ({ address: undefined, chainId: undefined })),
  getBalance: vi.fn(),
}));

vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useConfig: () => ({}),
  usePublicClient: () => ({ getBalance: wallet.getBalance, call: vi.fn(), readContract: vi.fn() }),
  useSwitchChain: () => ({ mutate: wallet.switchChain }),
  useConnection: () => ({ isConnected: Boolean(wallet.farm.account), chainId: wallet.farm.walletChainId }),
}));

vi.mock("wagmi/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi/actions")>()),
  getConnection: wallet.getConnection,
  sendTransaction: wallet.sendTransaction,
}));

vi.mock("@/components/FarmContext", () => ({
  useFarm: () => ({ ...wallet.farm, pickChain: noop, selectVault: noop, canSign: false }),
  useFarmVaults: () => ({ list: [], owned: [], checkingRemembered: false }),
  vaultHref: (base: string) => base,
}));

const { FaucetCard } = await import("@/components/FaucetCard");
const { DepositForm } = await import("@/components/DepositForm");
const { FaucetScreen } = await import("@/screens/FaucetScreen");

const baseSepolia: ChainConfig = { ...baseSepoliaConfig, drip: undefined, faucet: BASE_FAUCET };
const hederaDrip: ChainConfig = { ...hederaTestnetConfig, drip: { url: DRIP_URL } };

function readyFaucetStatus(): FaucetStatus {
  const [tUSDC, tWBTC] = baseSepoliaConfig.tokens;
  const payouts: readonly [FaucetPayout, FaucetPayout] = [
    { token: tUSDC.address, amount: 1_000_000_000n, balance: 500_000_000_000n, info: tUSDC },
    { token: tWBTC.address, amount: 1_000_000n, balance: 500_000_000n, info: tWBTC },
  ];
  return {
    faucet: BASE_FAUCET,
    account: ACCOUNT,
    paused: false,
    lastClaim: 0n,
    cooldownSeconds: DAY,
    payouts,
    nextClaimAt: 0n,
    state: { status: "ready" },
  };
}

function seededClient(config: ChainConfig, nativeBalance: bigint | undefined): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["faucetStatus", config.id, BASE_FAUCET.toLowerCase(), ACCOUNT.toLowerCase()], readyFaucetStatus());
  if (nativeBalance !== undefined) {
    client.setQueryData(["walletNativeBalance", config.id, ACCOUNT.toLowerCase()], nativeBalance);
  }
  return client;
}

function render(client: QueryClient, element: ReactElement): string {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, element));
}

function faucetSection(html: string): string {
  const start = html.indexOf('data-faucet-mode="contract"');
  expect(start, "contract faucet card is mounted").toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</section>", start));
}

function claimButton(section: string): string {
  const match = section.match(/<button[^>]*>(?:(?!<\/button>).)*Claim test tokens<\/button>/);
  expect(match, "claim button rendered").not.toBeNull();
  return match![0];
}

function hasSwitchButton(section: string): boolean {
  return /<button[^>]*>\s*Use Base Sepolia\s*<\/button>/.test(section);
}

function depositFormWithInlineCard() {
  const [tUSDC] = baseSepoliaConfig.tokens;
  return createElement(DepositForm, {
    config: baseSepolia,
    vault: VAULT,
    vaultName: "Test vault",
    vaultOwner: ACCOUNT,
    account: ACCOUNT,
    onChain: true,
    verified: true,
    isOwner: true,
    tokens: [{ address: tUSDC.address, symbol: "tUSDC", decimals: 6, allowed: true, vaultBalance: 0n, walletBalance: 0n }],
    prepare: vi.fn(),
    simulate: vi.fn(),
    send: vi.fn(),
    faucetSlot: createElement(FaucetCard, { variant: "inline" }),
  });
}

const SURFACES = [
  { name: "/faucet screen", element: () => createElement(FaucetScreen) },
  { name: "DepositForm inline card", element: depositFormWithInlineCard },
] as const;

beforeEach(() => {
  wallet.switchChain.mockReset();
  wallet.sendTransaction.mockReset();
  wallet.getConnection.mockClear();
  wallet.getBalance.mockReset();
});

describe("FaucetCard intrinsic zero-gas guard on /faucet and DepositForm", () => {
  for (const surface of SURFACES) {
    it(`${surface.name}: 0 ETH on Base Sepolia keeps Claim off and shows no network switch, with no wallet request`, () => {
      for (const walletChainId of [baseSepolia.id, hederaTestnetConfig.id]) {
        wallet.farm = { config: baseSepolia, account: ACCOUNT, walletChainId };
        const section = faucetSection(render(seededClient(baseSepolia, 0n), surface.element()));
        expect(section).toContain('data-faucet-state="zero-gas"');
        expect(claimButton(section)).toContain("disabled");
        expect(hasSwitchButton(section)).toBe(false);
        expect(section).toContain("Get test ETH for network fees first. Claim stays off until your wallet has ETH.");
      }
      expect(wallet.sendTransaction).not.toHaveBeenCalled();
      expect(wallet.switchChain).not.toHaveBeenCalled();
      expect(wallet.getConnection).not.toHaveBeenCalled();
    });

    it(`${surface.name}: unknown or loading gas counts as not yet safe`, () => {
      for (const walletChainId of [baseSepolia.id, hederaTestnetConfig.id]) {
        wallet.farm = { config: baseSepolia, account: ACCOUNT, walletChainId };
        const section = faucetSection(render(seededClient(baseSepolia, undefined), surface.element()));
        expect(section).toContain('data-faucet-state="checking-gas"');
        expect(claimButton(section)).toContain("disabled");
        expect(hasSwitchButton(section)).toBe(false);
      }
      expect(wallet.sendTransaction).not.toHaveBeenCalled();
      expect(wallet.switchChain).not.toHaveBeenCalled();
    });

    it(`${surface.name}: control, once gas is known and above zero Claim unlocks and the switch returns`, () => {
      wallet.farm = { config: baseSepolia, account: ACCOUNT, walletChainId: baseSepolia.id };
      const onChain = faucetSection(render(seededClient(baseSepolia, 10n ** 15n), surface.element()));
      expect(onChain).toContain('data-faucet-state="ready"');
      expect(claimButton(onChain)).not.toContain("disabled");

      wallet.farm = { config: baseSepolia, account: ACCOUNT, walletChainId: hederaTestnetConfig.id };
      const wrongChain = faucetSection(render(seededClient(baseSepolia, 10n ** 15n), surface.element()));
      expect(wrongChain).toContain('data-faucet-state="wrong-chain"');
      expect(hasSwitchButton(wrongChain)).toBe(true);
    });
  }

  it("Hedera drip still works at 0 HBAR: Send test funds stays enabled with no signature or gas check", () => {
    wallet.farm = { config: hederaDrip, account: ACCOUNT, walletChainId: hederaDrip.id };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["walletNativeBalance", hederaDrip.id, ACCOUNT.toLowerCase()], 0n);
    const status: DripStatus = {
      enabled: true,
      chainId: hederaDrip.id,
      cooldownSeconds: DAY,
      amounts: [{ asset: "HBAR", amount: "20", rawAmount: "20000000000000000000", decimals: 18 }],
      eligible: true,
    };
    client.setQueryData(["dripStatus", hederaDrip.id, DRIP_URL, ACCOUNT.toLowerCase()], status);

    const html = render(client, createElement(FaucetScreen));
    expect(html).toContain('data-faucet-mode="drip"');
    expect(html).not.toContain('data-faucet-mode="contract"');
    expect(html).toMatch(/<button type="submit"(?![^>]*disabled)[^>]*>(?:(?!<\/button>).)*Send test funds<\/button>/);
    expect(html).not.toContain("Claim stays off until your wallet has");
    expect(wallet.sendTransaction).not.toHaveBeenCalled();
    expect(wallet.switchChain).not.toHaveBeenCalled();
  });
});
