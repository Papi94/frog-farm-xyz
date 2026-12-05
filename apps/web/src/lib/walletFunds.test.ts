import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress, http, type Address } from "viem";
import { base, baseSepolia, hedera, hederaTestnet } from "viem/chains";
import { describe, expect, it, vi } from "vitest";
import { createConfig } from "wagmi";
import { connect, disconnect, getConnection, switchChain } from "wagmi/actions";
import { mock } from "wagmi/connectors";
import { WalletDialogTestFundsSection } from "@/components/AppShell";
import { DripCardView, FaucetCardView } from "@/components/FaucetCard";
import { ConnectStepsBar } from "@/components/GameModals";
import { TEST_FUNDS_DIALOG_KIND, TestFundsModalView } from "@/components/TestFundsModal";
import { baseConfig, baseSepoliaConfig, hederaConfig, hederaTestnetConfig } from "@/config/chains";
import { dialogTabTarget } from "@/lib/dialogFocus";
import { countOpenDialogs, registerOpenDialog, subscribeOpenDialogs } from "@/lib/openDialogs";
import { BASE_SEPOLIA_GAS_FAUCET_URL, type DripStatus } from "@/lib/drip";
import type { FaucetStatus } from "@/lib/faucet";
import {
  clearTestFundsDismissed,
  evaluateTestnetWalletFunds,
  formatWalletBalanceItems,
  isTestFundsAvailable,
  isTestFundsDismissed,
  markTestFundsDismissed,
  shouldAutoOpenTestFundsModal,
  testFundsDismissalKey,
  testFundsSummaryLine,
  type StorageLike,
} from "@/lib/walletFunds";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const ADDR_A = getAddress("0x111111111111111111111111111111111111abcd");
const ADDR_A_LOWER = "0x111111111111111111111111111111111111abcd" as Address;
const ADDR_B = "0x2222222222222222222222222222222222222222" as Address;
const noop = () => {};

function createMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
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

function findElement(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | undefined {
  if (!isValidElement(node)) {
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findElement(child, predicate);
        if (hit) return hit;
      }
    }
    return undefined;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  return findElement(el.props.children as ReactNode, predicate);
}

function zeroTokenBalances(config: typeof hederaTestnetConfig | typeof baseSepoliaConfig) {
  return Object.fromEntries(config.tokens.map((t) => [t.address.toLowerCase(), 0n]));
}

function sampleDripStatus(): DripStatus {
  return {
    enabled: true,
    chainId: hederaTestnetConfig.id,
    cooldownSeconds: 86_400n,
    amounts: [
      { asset: "HBAR", amount: "20", rawAmount: "20000000000000000000", decimals: 18 },
      { asset: "tUSDC", contract: hederaTestnetConfig.tokens[0].address, amount: "1000", rawAmount: "1000000000", decimals: 6 },
      { asset: "tWBTC", contract: hederaTestnetConfig.tokens[1].address, amount: "0.01", rawAmount: "1000000", decimals: 8 },
    ],
    eligible: true,
  };
}

function sampleContractFaucetStatus(): FaucetStatus {
  const [tusdc, twbtc] = baseSepoliaConfig.tokens;
  return {
    faucet: baseSepoliaConfig.faucet!,
    account: ADDR_A,
    paused: false,
    lastClaim: 0n,
    cooldownSeconds: 86_400n,
    nextClaimAt: 0n,
    payouts: [
      { token: tusdc.address, amount: 1_000_000_000n, balance: 100_000_000_000n, info: tusdc },
      { token: twbtc.address, amount: 20_000_000n, balance: 100_000_000_000n, info: twbtc },
    ],
    state: { status: "ready" },
  };
}

describe("walletFunds balance-empty detection across all 4 combinations and mainnets", () => {
  it("classifies neither, gas-only, tokens-only, and both accurately on Hedera testnet and Base Sepolia", () => {
    for (const config of [hederaTestnetConfig, baseSepoliaConfig]) {
      const [tusdc, twbtc] = config.tokens;
      const t0 = tusdc.address.toLowerCase();
      const t1 = twbtc.address.toLowerCase();

      // 1. Neither gas nor tokens
      const neither = evaluateTestnetWalletFunds({
        config,
        nativeBalance: 0n,
        tokenBalances: { [t0]: 0n, [t1]: 0n },
      });
      expect(neither).toEqual({
        eligible: true,
        loaded: true,
        hasGas: false,
        hasTokens: false,
        needsFunds: true,
        reason: "no-gas-or-tokens",
      });
      expect(testFundsSummaryLine(config, neither)).toBe(
        `Your wallet has no ${config.nativeSymbol} for network fees and no tUSDC or tWBTC on ${config.name}.`,
      );

      // 2. Gas only (0 tUSDC and 0 tWBTC)
      const gasOnly = evaluateTestnetWalletFunds({
        config,
        nativeBalance: 10n ** 17n,
        tokenBalances: { [t0]: 0n, [t1]: 0n },
      });
      expect(gasOnly).toEqual({
        eligible: true,
        loaded: true,
        hasGas: true,
        hasTokens: false,
        needsFunds: true,
        reason: "no-tokens",
      });
      expect(testFundsSummaryLine(config, gasOnly)).toBe(
        `Your wallet has no tUSDC or tWBTC to deposit on ${config.name}.`,
      );

      // 3. Tokens only (0 native gas, positive tUSDC or tWBTC)
      const tokensOnly = evaluateTestnetWalletFunds({
        config,
        nativeBalance: 0n,
        tokenBalances: { [t0]: 50_000_000n, [t1]: 0n },
      });
      expect(tokensOnly).toEqual({
        eligible: true,
        loaded: true,
        hasGas: false,
        hasTokens: true,
        needsFunds: true,
        reason: "no-gas",
      });
      expect(testFundsSummaryLine(config, tokensOnly)).toBe(
        `Your wallet has no ${config.nativeSymbol} for network fees on ${config.name}.`,
      );

      // 4. Both gas and at least one token (tUSDC or tWBTC)
      const bothTusdc = evaluateTestnetWalletFunds({
        config,
        nativeBalance: 10n ** 17n,
        tokenBalances: { [t0]: 50_000_000n, [t1]: 0n },
      });
      expect(bothTusdc).toEqual({
        eligible: true,
        loaded: true,
        hasGas: true,
        hasTokens: true,
        needsFunds: false,
        reason: "funded",
      });

      const bothTwbtc = evaluateTestnetWalletFunds({
        config,
        nativeBalance: 10n ** 17n,
        tokenBalances: { [t0]: 0n, [t1]: 100_000n },
      });
      expect(bothTwbtc.needsFunds).toBe(false);
      expect(bothTwbtc.reason).toBe("funded");

      // Loading / failed RPC reads stay fail-safe (never pop up while balances are unresolved)
      const loadingNative = evaluateTestnetWalletFunds({
        config,
        nativeBalance: undefined,
        tokenBalances: { [t0]: 0n, [t1]: 0n },
      });
      expect(loadingNative.loaded).toBe(false);
      expect(loadingNative.needsFunds).toBe(false);
      expect(loadingNative.reason).toBe("loading");
      expect(testFundsSummaryLine(config, loadingNative)).toBe(`Checking wallet balances on ${config.name}.`);

      const loadingPartialToken = evaluateTestnetWalletFunds({
        config,
        nativeBalance: 10n ** 17n,
        tokenBalances: { [t0]: 0n, [t1]: undefined },
      });
      expect(loadingPartialToken.loaded).toBe(false);
      expect(loadingPartialToken.needsFunds).toBe(false);
    }
  });

  it("never enables or renders test funds on mainnets (8453 Base and 295 Hedera mainnet)", () => {
    for (const mainnet of [baseConfig, hederaConfig]) {
      expect(isTestFundsAvailable(mainnet)).toBe(false);

      const evaluated = evaluateTestnetWalletFunds({
        config: mainnet,
        nativeBalance: 0n,
        tokenBalances: {},
      });
      expect(evaluated.eligible).toBe(false);
      expect(evaluated.needsFunds).toBe(false);
      expect(evaluated.reason).toBe("not-testnet");

      expect(
        shouldAutoOpenTestFundsModal({
          config: mainnet,
          account: ADDR_A,
          evaluation: {
            eligible: true,
            loaded: true,
            hasGas: false,
            hasTokens: false,
            needsFunds: true,
            reason: "no-gas-or-tokens",
          },
          dismissed: false,
        }),
      ).toBe(false);

      expect(
        renderToStaticMarkup(
          createElement(TestFundsModalView, {
            config: mainnet,
            account: ADDR_A,
            evaluation: evaluated,
            nativeBalance: 0n,
            tokenBalances: {},
            onClose: noop,
          }),
        ),
      ).toBe("");

      expect(
        renderToStaticMarkup(
          createElement(WalletDialogTestFundsSection, {
            config: mainnet,
            onOpenTestFunds: noop,
          }),
        ),
      ).toBe("");
    }
  });
});

describe("walletFunds dismissal memory per address and chain", () => {
  it("persists dismissal independently per (chainId, address) and never nags on reload", () => {
    const store = createMemoryStorage();
    const emptyEval = evaluateTestnetWalletFunds({
      config: hederaTestnetConfig,
      nativeBalance: 0n,
      tokenBalances: zeroTokenBalances(hederaTestnetConfig),
    });

    expect(testFundsDismissalKey(296, ADDR_A)).toBe(`frogfarm:test-funds-dismissed:296:${ADDR_A.toLowerCase()}`);
    expect(isTestFundsDismissed(296, ADDR_A, store)).toBe(false);
    expect(
      shouldAutoOpenTestFundsModal({
        config: hederaTestnetConfig,
        account: ADDR_A,
        evaluation: emptyEval,
        dismissed: isTestFundsDismissed(296, ADDR_A, store),
      }),
    ).toBe(true);

    // Dismissing on Hedera testnet for ADDR_A remembers dismissal for that exact pair only (case-insensitive)
    markTestFundsDismissed(296, ADDR_A, store);
    expect(isTestFundsDismissed(296, ADDR_A_LOWER, store)).toBe(true);
    expect(
      shouldAutoOpenTestFundsModal({
        config: hederaTestnetConfig,
        account: ADDR_A,
        evaluation: emptyEval,
        dismissed: isTestFundsDismissed(296, ADDR_A, store),
      }),
    ).toBe(false);

    // Same address on Base Sepolia is NOT dismissed
    const sepoliaEval = evaluateTestnetWalletFunds({
      config: baseSepoliaConfig,
      nativeBalance: 0n,
      tokenBalances: zeroTokenBalances(baseSepoliaConfig),
    });
    expect(isTestFundsDismissed(84532, ADDR_A, store)).toBe(false);
    expect(
      shouldAutoOpenTestFundsModal({
        config: baseSepoliaConfig,
        account: ADDR_A,
        evaluation: sepoliaEval,
        dismissed: isTestFundsDismissed(84532, ADDR_A, store),
      }),
    ).toBe(true);

    // Different address on Hedera testnet is NOT dismissed
    expect(isTestFundsDismissed(296, ADDR_B, store)).toBe(false);
    expect(
      shouldAutoOpenTestFundsModal({
        config: hederaTestnetConfig,
        account: ADDR_B,
        evaluation: emptyEval,
        dismissed: isTestFundsDismissed(296, ADDR_B, store),
      }),
    ).toBe(true);

    // Visiting /faucet directly does not auto-open the modal on top of the faucet page
    expect(
      shouldAutoOpenTestFundsModal({
        config: hederaTestnetConfig,
        account: ADDR_B,
        evaluation: emptyEval,
        dismissed: false,
        route: "/faucet",
      }),
    ).toBe(false);

    // Clearing dismissal resets only that pair
    clearTestFundsDismissed(296, ADDR_A, store);
    expect(isTestFundsDismissed(296, ADDR_A, store)).toBe(false);
  });
});

describe("mocked wagmi connector flow, menu reopen, zero-gas safety, and modal focus trap", () => {
  it("reads connected account from a mocked wagmi connector, opens TestFundsModal with prefilled address, re-checks after drip, and guards Base Sepolia zero-gas", async () => {
    const mockConnector = mock({ accounts: [ADDR_A, ADDR_B] });
    const wagmiConfig = createConfig({
      chains: [baseSepolia, hederaTestnet, base, hedera],
      connectors: [mockConnector],
      transports: {
        [baseSepolia.id]: http(),
        [hederaTestnet.id]: http(),
        [base.id]: http(),
        [hedera.id]: http(),
      },
    });

    const store = createMemoryStorage();

    // Disconnected -> never auto-opens
    expect(getConnection(wagmiConfig).status).toBe("disconnected");
    expect(
      shouldAutoOpenTestFundsModal({
        config: hederaTestnetConfig,
        account: getConnection(wagmiConfig).address,
        evaluation: evaluateTestnetWalletFunds({
          config: hederaTestnetConfig,
          nativeBalance: 0n,
          tokenBalances: zeroTokenBalances(hederaTestnetConfig),
        }),
        dismissed: false,
      }),
    ).toBe(false);

    // Connect mocked wallet on Hedera testnet (296)
    await connect(wagmiConfig, { connector: wagmiConfig.connectors[0], chainId: hederaTestnet.id });
    const hederaConn = getConnection(wagmiConfig);
    expect(hederaConn).toMatchObject({ status: "connected", address: ADDR_A, chainId: 296 });

    const hederaZeroBalances = zeroTokenBalances(hederaTestnetConfig);
    const hederaEmpty = evaluateTestnetWalletFunds({
      config: hederaTestnetConfig,
      nativeBalance: 0n,
      tokenBalances: hederaZeroBalances,
    });
    expect(
      shouldAutoOpenTestFundsModal({
        config: hederaTestnetConfig,
        account: hederaConn.address,
        evaluation: hederaEmpty,
        dismissed: isTestFundsDismissed(296, hederaConn.address, store),
      }),
    ).toBe(true);

    // Render Hedera TestFundsModal with prefilled connected address and no signature prompt
    const hederaModalHtml = renderToStaticMarkup(
      createElement(TestFundsModalView, {
        config: hederaTestnetConfig,
        account: hederaConn.address,
        evaluation: hederaEmpty,
        nativeBalance: 0n,
        tokenBalances: hederaZeroBalances,
        onRecheckBalances: noop,
        onClose: noop,
        faucetSlot: createElement(DripCardView, {
          config: hederaTestnetConfig,
          addressInput: hederaConn.address!,
          onAddressChange: noop,
          connectedAccount: hederaConn.address,
          status: sampleDripStatus(),
          onRequestDrip: noop,
          variant: "inline",
        }),
      }),
    );
    const hederaText = stripTags(hederaModalHtml);
    expect(hederaModalHtml).toContain('role="dialog"');
    expect(hederaModalHtml).toContain('aria-modal="true"');
    expect(hederaModalHtml).toContain('aria-label="Close dialog"');
    expect(hederaModalHtml).toContain(`value="${ADDR_A}"`);
    expect(hederaText).toContain("Get test funds");
    expect(hederaText).toContain("Testnet · no real value");
    expect(hederaText).toContain("Your wallet has no HBAR for network fees and no tUSDC or tWBTC on Hedera testnet.");
    expect(hederaText).toContain("with no signature needed.");
    expect(hederaText).toContain("Check balances again");
    expect(hederaText).toContain("Not now");
    expect(formatWalletBalanceItems(hederaTestnetConfig, 0n, hederaZeroBalances)).toEqual([
      { symbol: "HBAR", label: "0 HBAR", isZero: true },
      { symbol: "tUSDC", label: "0 tUSDC", isZero: true },
      { symbol: "tWBTC", label: "0 tWBTC", isZero: true },
    ]);

    // After a successful drip re-check updates balances, wallet is funded and needsFunds becomes false
    const hederaFunded = evaluateTestnetWalletFunds({
      config: hederaTestnetConfig,
      nativeBalance: 10n * 10n ** 18n,
      tokenBalances: {
        [hederaTestnetConfig.tokens[0].address.toLowerCase()]: 100_000_000n,
        [hederaTestnetConfig.tokens[1].address.toLowerCase()]: 1_000_000n,
      },
    });
    expect(hederaFunded.needsFunds).toBe(false);
    expect(hederaFunded.reason).toBe("funded");

    // Dismiss on Hedera testnet, then reopen from top-right wallet menu button
    markTestFundsDismissed(296, hederaConn.address, store);
    expect(
      shouldAutoOpenTestFundsModal({
        config: hederaTestnetConfig,
        account: hederaConn.address,
        evaluation: hederaEmpty,
        dismissed: isTestFundsDismissed(296, hederaConn.address, store),
      }),
    ).toBe(false);

    const reopenSpy = vi.fn();
    const menuTree = WalletDialogTestFundsSection({
      config: hederaTestnetConfig,
      onOpenTestFunds: reopenSpy,
    });
    const reopenButton = findElement(menuTree, (el) => el.type === "button");
    expect(reopenButton).toBeDefined();
    (reopenButton!.props.onClick as () => void)();
    expect(reopenSpy).toHaveBeenCalledTimes(1);

    // Switch mocked wallet to Base Sepolia (84532): zero ETH blocks contract signing & shows public ETH faucet line
    await switchChain(wagmiConfig, { chainId: baseSepolia.id });
    const sepoliaConn = getConnection(wagmiConfig);
    expect(sepoliaConn.chainId).toBe(84532);

    const sepoliaZeroBalances = zeroTokenBalances(baseSepoliaConfig);
    const sepoliaZeroEth = evaluateTestnetWalletFunds({
      config: baseSepoliaConfig,
      nativeBalance: 0n,
      tokenBalances: sepoliaZeroBalances,
    });
    const sepoliaModalHtml = renderToStaticMarkup(
      createElement(TestFundsModalView, {
        config: baseSepoliaConfig,
        account: sepoliaConn.address,
        evaluation: sepoliaZeroEth,
        nativeBalance: 0n,
        tokenBalances: sepoliaZeroBalances,
        onRecheckBalances: noop,
        onClose: noop,
        faucetSlot: createElement(FaucetCardView, {
          config: baseSepoliaConfig,
          account: sepoliaConn.address,
          onChain: true,
          nativeBalance: 0n,
          status: sampleContractFaucetStatus(),
          txState: { status: "idle" },
          onClaim: noop,
          onSwitchChain: noop,
          variant: "inline",
        }),
      }),
    );
    const sepoliaText = stripTags(sepoliaModalHtml);
    expect(sepoliaText).toContain("Testnet · no real value");
    expect(sepoliaText).toContain("Test ETH for network fees comes from a public Base Sepolia faucet.");
    expect(sepoliaText).toContain("Get test ETH for network fees first. Claim stays off until your wallet has ETH.");
    expect(sepoliaModalHtml).toContain(BASE_SEPOLIA_GAS_FAUCET_URL);
    expect(sepoliaModalHtml).toMatch(/<button[^>]*disabled[^>]*>.*?Claim test tokens<\/button>/);

    // Once Base Sepolia wallet has gas (> 0 ETH) but 0 tokens, Claim test tokens unlocks
    const sepoliaGasOnly = evaluateTestnetWalletFunds({
      config: baseSepoliaConfig,
      nativeBalance: 5n * 10n ** 15n,
      tokenBalances: sepoliaZeroBalances,
    });
    expect(sepoliaGasOnly.needsFunds).toBe(true);
    expect(sepoliaGasOnly.hasGas).toBe(true);
    const sepoliaGasOnlyHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: baseSepoliaConfig,
        account: sepoliaConn.address,
        onChain: true,
        nativeBalance: 5n * 10n ** 15n,
        status: sampleContractFaucetStatus(),
        txState: { status: "idle" },
        onClaim: noop,
        variant: "inline",
      }),
    );
    expect(sepoliaGasOnlyHtml).toContain('data-faucet-state="ready"');
    expect(sepoliaGasOnlyHtml).not.toMatch(/<button[^>]*disabled[^>]*>.*?Claim test tokens<\/button>/);

    // Switch mocked wallet to Base mainnet (8453): never renders modal or wallet-menu item
    await switchChain(wagmiConfig, { chainId: base.id });
    expect(getConnection(wagmiConfig).chainId).toBe(8453);
    expect(WalletDialogTestFundsSection({ config: baseConfig, onOpenTestFunds: noop })).toBeNull();

    await disconnect(wagmiConfig);
    expect(getConnection(wagmiConfig).status).toBe("disconnected");
  });

  it("holds auto-open while any other dialog is open, including create vault, and allows it once they close", () => {
    const emptyEval = evaluateTestnetWalletFunds({
      config: baseSepoliaConfig,
      nativeBalance: 0n,
      tokenBalances: zeroTokenBalances(baseSepoliaConfig),
    });
    const autoOpen = (otherDialogOpen: boolean) =>
      shouldAutoOpenTestFundsModal({
        config: baseSepoliaConfig,
        account: ADDR_A,
        evaluation: emptyEval,
        dismissed: false,
        route: "/",
        otherDialogOpen,
      });

    let notified = 0;
    const unsubscribe = subscribeOpenDialogs(() => {
      notified += 1;
    });
    expect(countOpenDialogs(TEST_FUNDS_DIALOG_KIND)).toBe(0);
    expect(autoOpen(countOpenDialogs(TEST_FUNDS_DIALOG_KIND) > 0)).toBe(true);

    // PlantFarmModal, connect, wallet, and search all render through the shared Modal, which registers while open.
    const closePlantFarm = registerOpenDialog();
    const closeSearch = registerOpenDialog();
    expect(countOpenDialogs(TEST_FUNDS_DIALOG_KIND)).toBe(2);
    expect(autoOpen(countOpenDialogs(TEST_FUNDS_DIALOG_KIND) > 0)).toBe(false);

    // The test funds modal itself never counts against its own auto-open.
    const closeTestFunds = registerOpenDialog(TEST_FUNDS_DIALOG_KIND);
    closePlantFarm();
    closeSearch();
    closeSearch();
    expect(countOpenDialogs(TEST_FUNDS_DIALOG_KIND)).toBe(0);
    expect(countOpenDialogs()).toBe(1);
    expect(autoOpen(countOpenDialogs(TEST_FUNDS_DIALOG_KIND) > 0)).toBe(true);
    closeTestFunds();
    expect(countOpenDialogs()).toBe(0);
    // Three opens and three closes; the repeated close is a no-op.
    expect(notified).toBe(6);
    unsubscribe();

    const uiSource = readFileSync(path.join(REPO_ROOT, "apps/web/src/components/ui.tsx"), "utf8");
    expect(uiSource).toContain("useEffect(() => registerOpenDialog(dialogKind), [dialogKind]);");
    const plantFarmSource = readFileSync(path.join(REPO_ROOT, "apps/web/src/components/GameModals.tsx"), "utf8");
    expect(plantFarmSource).toMatch(/export function PlantFarmModal[\s\S]*?<Modal/);
    const testFundsSource = readFileSync(path.join(REPO_ROOT, "apps/web/src/components/TestFundsModal.tsx"), "utf8");
    expect(testFundsSource).toContain("dialogKind={TEST_FUNDS_DIALOG_KIND}");
    const appShellSource = readFileSync(path.join(REPO_ROOT, "apps/web/src/components/AppShell.tsx"), "utf8");
    expect(appShellSource).toContain("useOpenDialogCount(TEST_FUNDS_DIALOG_KIND) > 0");
    expect(appShellSource).toContain("otherDialogOpen: connectOpen || walletOpen || search || boundary || otherDialogsOpen");
  });

  it("enforces accessible dialog focus trap, Escape dismissal, and backdrop close via shared Modal", () => {
    const stops = ["close-x", "address-copy", "drip-input", "send-btn", "recheck-btn", "not-now-btn"];
    // Tab on last stop wraps to first stop (close X)
    expect(dialogTabTarget(stops, "not-now-btn", "dialog", true, false)).toBe("close-x");
    // Shift+Tab on first stop wraps to last stop (Not now)
    expect(dialogTabTarget(stops, "close-x", "dialog", true, true)).toBe("not-now-btn");
    // Focus escaped outside dialog snaps back in
    expect(dialogTabTarget(stops, "outside-nav", "dialog", false, false)).toBe("close-x");
    expect(dialogTabTarget(stops, "outside-nav", "dialog", false, true)).toBe("not-now-btn");
    // Tab inside middle lets browser advance naturally
    expect(dialogTabTarget(stops, "drip-input", "dialog", true, false)).toBeUndefined();

    // Shared Modal implements X close, Escape key, backdrop click, and dialogTabTarget focus trap
    const uiSource = readFileSync(path.join(REPO_ROOT, "apps/web/src/components/ui.tsx"), "utf8");
    expect(uiSource).toContain('e.key === "Escape"');
    expect(uiSource).toContain('e.key === "Tab"');
    expect(uiSource).toContain("dialogTabTarget");
    expect(uiSource).toContain("e.target === e.currentTarget && onClose()");
    expect(uiSource).toContain('aria-label="Close dialog"');
  });

  it("renders ConnectStepsBar progress with aria-current='step', check mark on step 1 when connected, flush ledger rail CSS, and plain connect footnote", () => {
    const disconnectedHtml = renderToStaticMarkup(createElement(ConnectStepsBar, { connected: false }));
    expect(disconnectedHtml).toContain('aria-label="Getting started steps"');
    expect(disconnectedHtml).toContain('class="ff-connect-step is-current" aria-current="step"');
    expect(disconnectedHtml).toMatch(/aria-current="step">.*?Connect wallet<\/span><\/li>/);
    expect(disconnectedHtml).not.toContain("is-done");
    expect(disconnectedHtml).not.toContain("style=");

    const connectedHtml = renderToStaticMarkup(createElement(ConnectStepsBar, { connected: true }));
    expect(connectedHtml).toMatch(/class="ff-connect-step is-done">.*?<svg[^>]*>.*?Connect wallet<\/span><\/li>/);
    expect(connectedHtml).toMatch(/class="ff-connect-step is-current" aria-current="step">.*?Create your vault<\/span><\/li>/);
    expect(connectedHtml).not.toContain("style=");

    const flowsCss = readFileSync(path.join(REPO_ROOT, "apps/web/src/styles/flows.css"), "utf8");
    expect(flowsCss).toContain(".flow-connect-card{padding:0!important}");
    expect(flowsCss).toContain(".flow-connect-card .ledger-form-body{padding:20px}");
    expect(flowsCss).toContain(".flow-connect-card .ledger-form-body{padding:16px 20px}");
    expect(flowsCss).not.toContain(".flow-connect-card{padding:32px!important}");
    expect(flowsCss).not.toContain(".flow-connect-card{padding:22px!important}");
    // The Owner wallet rail h2 follows ledger.css on both breakpoints; no flows.css rule may resize it.
    expect(flowsCss).not.toMatch(/\.flow-connect-card[^{]*h2/);
    const ledgerCss = readFileSync(path.join(REPO_ROOT, "apps/web/src/styles/ledger.css"), "utf8");
    expect(ledgerCss).toContain(".vault-ledger-rail h2 { display: inline-flex; align-items: center; gap: 8px; margin: 0; font-size: 1.16rem; }");
    const gameCss = readFileSync(path.join(REPO_ROOT, "apps/web/src/styles/game.css"), "utf8");
    for (const token of ["--ff-sage-ink", "--ff-gold-hi", "--ff-gold", "--ff-moss", "--ff-pine"]) {
      expect(gameCss, token).toMatch(new RegExp(`^\\s*${token}:\\s*#[0-9a-f]{6};`, "m"));
    }

    const connectSrc = readFileSync(path.join(REPO_ROOT, "apps/web/src/screens/ConnectScreen.tsx"), "utf8");
    expect(connectSrc).not.toContain("permission logic;");
    expect(connectSrc).not.toContain("style={{");
  });
});
