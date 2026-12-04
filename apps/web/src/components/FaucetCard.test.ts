import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address, Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import { DepositForm } from "@/components/DepositForm";
import {
  FaucetCardView,
  HEDERA_HBAR_FAUCET_URL,
  formatCooldownTime,
  formatFaucetOffer,
  formatPayoutLabel,
} from "@/components/FaucetCard";
import { baseConfig, baseSepoliaConfig, hederaConfig, hederaTestnetConfig } from "@/config/chains";
import { faucetAddress, type FaucetPayout, type FaucetStatus } from "@/lib/faucet";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const WEB_SRC = path.join(REPO_ROOT, "apps/web/src");

const ACCOUNT = "0x1111111111111111111111111111111111111111" as Address;
const VAULT = "0x2222222222222222222222222222222222222222" as Address;
const TX_HASH = "0x3333333333333333333333333333333333333333333333333333333333333333" as Hex;
const DAY = 86_400n;
const noop = () => {};

const [tUSDC, tWBTC] = hederaTestnetConfig.tokens;
const FAUCET = faucetAddress(hederaTestnetConfig)!;

function samplePayouts(): readonly [FaucetPayout, FaucetPayout] {
  return [
    { token: tUSDC.address, amount: 1_000_000_000n, balance: 500_000_000_000n, info: tUSDC },
    { token: tWBTC.address, amount: 1_000_000n, balance: 500_000_000n, info: tWBTC },
  ];
}

function sampleStatus(overrides: Partial<FaucetStatus> = {}): FaucetStatus {
  return {
    faucet: FAUCET,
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

describe("FaucetCard formatting helpers", () => {
  it("formats payouts and offer copy cleanly from contract values", () => {
    const payouts = samplePayouts();
    expect(formatPayoutLabel(payouts[0])).toBe("1,000 tUSDC");
    expect(formatPayoutLabel(payouts[1])).toBe("0.01 tWBTC");
    expect(formatFaucetOffer(payouts, DAY)).toBe("Get 1,000 tUSDC and 0.01 tWBTC to try Frog Farm. Once a day.");
    expect(formatFaucetOffer(payouts, 3_600n)).toBe("Get 1,000 tUSDC and 0.01 tWBTC to try Frog Farm. Once every 1h.");
    expect(formatCooldownTime(1_800_086_400n)).toBe("Jan 16, 2027 · 08:00 UTC");
  });
});

describe("FaucetCardView states and network guardrails", () => {
  it("renders nothing on mainnets or chains without a configured faucet", () => {
    for (const chain of [baseConfig, hederaConfig, baseSepoliaConfig, { ...hederaConfig, faucet: FAUCET }]) {
      const html = renderToStaticMarkup(
        createElement(FaucetCardView, {
          config: chain,
          account: ACCOUNT,
          canSign: true,
          status: sampleStatus(),
          txState: { status: "idle" },
          onClaim: noop,
        }),
      );
      expect(html, chain.name).toBe("");
    }
  });

  it("renders ready state on Hedera testnet with offer copy, claim CTA, and Hedera HBAR faucet link", () => {
    const html = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        canSign: true,
        status: sampleStatus(),
        txState: { status: "idle" },
        onClaim: noop,
      }),
    );
    const text = stripTags(html);

    expect(html).toContain('data-faucet-state="ready"');
    expect(text).toContain("Get test tokens");
    expect(text).toContain("Ready");
    expect(text).toContain("Get 1,000 tUSDC and 0.01 tWBTC to try Frog Farm. Once a day.");
    expect(text).toContain("You also need a little test HBAR for network fees.");
    expect(html).toContain(`href="${HEDERA_HBAR_FAUCET_URL}"`);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain("disabled");
  });

  it("renders cooldown state with 'Come back after <time>' and disabled button", () => {
    const nextClaimAt = 1_800_086_400n;
    const html = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        canSign: true,
        status: sampleStatus({
          lastClaim: nextClaimAt - DAY,
          nextClaimAt,
          state: { status: "cooldown", nextClaimAt, secondsLeft: 3_600n },
        }),
        txState: { status: "idle" },
        onClaim: noop,
      }),
    );
    const text = stripTags(html);

    expect(html).toContain('data-faucet-state="cooldown"');
    expect(text).toContain("Claimed today");
    expect(text).toContain("Come back after Jan 16, 2027 · 08:00 UTC.");
    expect(html).toContain("disabled");
  });

  it("renders empty and paused states cleanly with disabled claim button", () => {
    const payouts = samplePayouts();
    const emptyPayout = { ...payouts[1], balance: 0n };
    const emptyHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        canSign: true,
        status: sampleStatus({
          payouts: [payouts[0], emptyPayout],
          state: { status: "empty", payout: emptyPayout },
        }),
        txState: { status: "idle" },
        onClaim: noop,
      }),
    );
    expect(emptyHtml).toContain('data-faucet-state="empty"');
    expect(stripTags(emptyHtml)).toContain("Empty");
    expect(stripTags(emptyHtml)).toContain("The faucet is out of tWBTC right now.");
    expect(emptyHtml).toContain("disabled");

    const pausedHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        canSign: true,
        status: sampleStatus({ paused: true, state: { status: "paused" } }),
        txState: { status: "idle" },
        onClaim: noop,
      }),
    );
    expect(pausedHtml).toContain('data-faucet-state="paused"');
    expect(stripTags(pausedHtml)).toContain("Paused");
    expect(stripTags(pausedHtml)).toContain("The test token faucet is paused right now.");
    expect(pausedHtml).toContain("disabled");
  });

  it("shows network-switch button when wallet is on another chain and receipt notice after claiming", () => {
    const switchHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        canSign: false,
        status: sampleStatus(),
        txState: { status: "idle" },
        onClaim: noop,
        onSwitchChain: noop,
      }),
    );
    expect(stripTags(switchHtml)).toContain(`Use ${hederaTestnetConfig.name}`);

    const confirmedHtml = renderToStaticMarkup(
      createElement(FaucetCardView, {
        config: hederaTestnetConfig,
        account: ACCOUNT,
        canSign: true,
        status: sampleStatus(),
        txState: { status: "confirmed", hash: TX_HASH },
        onClaim: noop,
      }),
    );
    expect(stripTags(confirmedHtml)).toContain("Test tokens claimed.");
    expect(stripTags(confirmedHtml)).toContain("Your balances are refreshing.");
    expect(confirmedHtml).toContain(TX_HASH);
  });

  it("mounts inline faucetSlot inside DepositForm only when the connected wallet has 0 tUSDC", () => {
    const slot = createElement(FaucetCardView, {
      config: hederaTestnetConfig,
      account: ACCOUNT,
      canSign: true,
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
  });

  it("uses lib/faucet helpers, existing useTx executeTx path, and token-pure CSS in game.css", () => {
    const src = readFileSync(path.join(WEB_SRC, "components/FaucetCard.tsx"), "utf8");
    for (const helper of ["faucetAddress", "readFaucetStatus", "formatPayout", "buildFaucetClaim", "faucetErrorMessage", "useTx"]) {
      expect(src).toContain(helper);
    }

    const css = readFileSync(path.join(WEB_SRC, "styles/game.css"), "utf8");
    const start = css.indexOf("Testnet Faucet Card (.faucet-*)");
    expect(start).toBeGreaterThan(-1);
    const added = css.slice(start);
    expect(added).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(added).not.toMatch(/\brgba?\s*\(/i);
    expect(added).not.toMatch(/\bbox-shadow\s*:/i);
  });
});
