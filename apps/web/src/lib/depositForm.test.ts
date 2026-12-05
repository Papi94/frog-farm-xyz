import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Address } from "viem";
import {
  AllowTokenReviewSummary,
  buildDepositPercentPresets,
  buildWatchAssetParams,
  DepositForm,
  requestWatchAsset,
  type DepositFormProps,
} from "@/components/DepositForm";
import { baseConfig, getChainConfig, hederaTestnetConfig } from "@/config/chains";
import { buildDeposit } from "./deposit";
import {
  CHAINLINK_OFF_GUARDED_LINE,
  CHAINLINK_OFF_PLAIN_MAINNET_LINE,
  CHAINLINK_OFF_PLAIN_TESTNET_LINE,
} from "./protections";
import {
  buildDepositTokenOptions,
  decodeDepositCall,
  maxDepositInput,
  presetExceedsWalletBalance,
  sendReviewedDeposit,
  submitDepositReview,
  validateDepositForm,
  type DepositAssetOption,
} from "./depositForm";

const OWNER = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9" as Address;
const OTHER = "0x8959eCE1CC5B6B330598141D82258E96c45Fd05b" as Address;
const VAULT = "0xc9Ba16C1BE988E2D541948dcc09f68B096872E25" as Address;
const TUSDC = "0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb" as Address;
const UNWHITELISTED = "0x000000000000000000000000000000000000beef" as Address;

const hedera = getChainConfig(296)!;

const whitelistedUsdc: DepositAssetOption = {
  address: TUSDC,
  symbol: "tUSDC",
  decimals: 6,
  allowed: true,
  vaultBalance: 10_000_000n,
  walletBalance: 5_000_000n,
};

function baseFormProps(overrides: Partial<DepositFormProps> = {}): DepositFormProps {
  return {
    config: hedera,
    vault: VAULT,
    vaultName: "0xc9Ba…2E25",
    vaultOwner: OWNER,
    account: OWNER,
    onChain: true,
    verified: true,
    isOwner: true,
    tokens: [whitelistedUsdc],
    prepare: vi.fn(),
    simulate: vi.fn(),
    send: vi.fn(),
    initialSelection: TUSDC,
    initialAmount: "1",
    ...overrides,
  };
}

describe("validateDepositForm disabled reasons", () => {
  const validInput = {
    account: OWNER,
    onChain: true,
    chainName: "Hedera testnet",
    verified: true,
    isOwner: true,
    vaultOwner: OWNER,
    token: whitelistedUsdc,
    amount: "2.5",
  };

  it("enables deposit when wallet, chain, owner, whitelist, and balance all pass", () => {
    const res = validateDepositForm(validInput);
    expect(res).toEqual({ canSubmit: true, rawAmount: 2_500_000n, reason: undefined, code: undefined });
  });

  it("allows depositing exact full wallet balance (Max)", () => {
    const max = maxDepositInput(whitelistedUsdc);
    expect(max).toBe("5");
    const res = validateDepositForm({ ...validInput, amount: max! });
    expect(res.canSubmit).toBe(true);
    expect(res.rawAmount).toBe(5_000_000n);
  });

  it("reports plain disabled reason when no wallet is connected", () => {
    const res = validateDepositForm({ ...validInput, account: undefined });
    expect(res.canSubmit).toBe(false);
    expect(res.code).toBe("no-wallet");
    expect(res.reason).toContain("Connect the vault owner's wallet");
  });

  it("reports plain disabled reason when wallet is on the wrong chain", () => {
    const res = validateDepositForm({ ...validInput, onChain: false });
    expect(res.canSubmit).toBe(false);
    expect(res.code).toBe("wrong-chain");
    expect(res.reason).toContain("Switch your wallet to Hedera testnet");
  });

  it("reports plain disabled reason when connected wallet is not the vault owner", () => {
    const res = validateDepositForm({ ...validInput, account: OTHER, isOwner: false });
    expect(res.canSubmit).toBe(false);
    expect(res.code).toBe("not-owner");
    expect(res.reason).toContain("0x53aa…92c9");
  });

  it("blocks deposits when token is not on the vault whitelist, even if configured on the chain", () => {
    const res = validateDepositForm({
      ...validInput,
      token: { ...whitelistedUsdc, address: UNWHITELISTED, symbol: "BAD", allowed: false, configured: false },
    });
    expect(res.canSubmit).toBe(false);
    expect(res.code).toBe("not-whitelisted");
    expect(res.reason).toContain("not on this vault's whitelist");

    const configuredNotWhitelisted: DepositAssetOption = {
      ...whitelistedUsdc,
      allowed: false,
      configured: true,
    };
    const resConfigured = validateDepositForm({ ...validInput, token: configuredNotWhitelisted });
    expect(resConfigured.canSubmit).toBe(false);
    expect(resConfigured.code).toBe("not-whitelisted");
    expect(resConfigured.reason).toContain("not on this vault's whitelist");
  });

  it("lists chain-configured tokens even when a new vault has zero whitelisted tokens", () => {
    const opts = buildDepositTokenOptions(
      [
        {
          address: TUSDC,
          symbol: "tUSDC",
          decimals: 6,
          balance: 0n,
          config: { allowed: false, oracleCheckDisabled: false, maxSpreadBps: 0, maxStaleness: 0, feed: OWNER },
        },
      ],
      { [TUSDC.toLowerCase()]: 35_000_000n },
      hedera.tokens,
    );
    expect(opts.length).toBeGreaterThanOrEqual(2);
    expect(opts[0]).toMatchObject({ symbol: "tUSDC", allowed: false, configured: true, walletBalance: 35_000_000n });
  });

  it("identifies quick-amount presets that exceed the wallet balance", () => {
    const smallWallet = { decimals: 6, walletBalance: 35_000_000n };
    expect(presetExceedsWalletBalance("10", smallWallet)).toBe(false);
    expect(presetExceedsWalletBalance("50", smallWallet)).toBe(true);
    expect(presetExceedsWalletBalance("100", smallWallet)).toBe(true);
    expect(presetExceedsWalletBalance("100", { decimals: 6, walletBalance: undefined })).toBe(false);
  });

  it("reports plain disabled reason for empty or zero amount", () => {
    expect(validateDepositForm({ ...validInput, amount: "" })).toMatchObject({
      canSubmit: false,
      code: "zero-amount",
    });
    expect(validateDepositForm({ ...validInput, amount: "0" })).toMatchObject({
      canSubmit: false,
      code: "zero-amount",
    });
  });

  it("reports plain disabled reason for malformed or over-precision amount", () => {
    const res = validateDepositForm({ ...validInput, amount: "1.1234567" });
    expect(res.canSubmit).toBe(false);
    expect(res.code).toBe("invalid-amount");
    expect(res.reason).toContain("up to 6 decimal places");
  });

  it("reports plain disabled reason when amount exceeds wallet balance", () => {
    const res = validateDepositForm({ ...validInput, amount: "10" });
    expect(res.canSubmit).toBe(false);
    expect(res.code).toBe("insufficient-balance");
    expect(res.reason).toContain("exceeds your wallet balance");
    expect(res.reason).toContain("5 tUSDC");
  });

  it("filters only whitelisted tokens with known decimals and pairs wallet balances", () => {
    const opts = buildDepositTokenOptions(
      [
        {
          address: TUSDC,
          symbol: "tUSDC",
          decimals: 6,
          balance: 10_000_000n,
          config: { allowed: true, oracleCheckDisabled: false, maxSpreadBps: 100, maxStaleness: 3600, feed: OWNER },
        },
        {
          address: UNWHITELISTED,
          symbol: "NOPE",
          decimals: 18,
          balance: 0n,
          config: { allowed: false, oracleCheckDisabled: false, maxSpreadBps: 100, maxStaleness: 3600, feed: OWNER },
        },
      ],
      { [TUSDC.toLowerCase()]: 5_000_000n },
    );
    expect(opts).toHaveLength(1);
    expect(opts[0]).toMatchObject({ symbol: "tUSDC", allowed: true, walletBalance: 5_000_000n });
  });
});

describe("DepositForm component render and submit path", () => {
  it("renders a real Deposit submit button, wallet balance, and Max button when valid", () => {
    const html = renderToStaticMarkup(React.createElement(DepositForm, baseFormProps()));
    expect(html).toContain("<form");
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>.*Deposit<\/button>/);
    expect(html).not.toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
    expect(html).toContain("In wallet: 5 tUSDC");
    expect(html).toContain("Wallet balance: 5 tUSDC");
    expect(html).toContain(">Max</button>");
    expect(html).not.toContain("plugs into this form next");
  });

  it("labels every input and exposes the disabled reason to assistive tech", () => {
    const html = renderToStaticMarkup(React.createElement(DepositForm, baseFormProps({ initialAmount: "0" })));
    const amountFor = html.match(/<label for="([^"]+)">Amount in tUSDC<\/label>/)?.[1];
    expect(amountFor).toBeTruthy();
    expect(html).toContain(`id="${amountFor}"`);
    const describedBy = html.match(/<button[^>]*type="submit"[^>]*aria-describedby="([^"]+)"/)?.[1];
    expect(describedBy).toBeTruthy();
    expect(html).toMatch(new RegExp(`<p id="${describedBy}"[^>]*role="status"[^>]*>.*Enter an amount greater than zero\\.</p>`));
    expect(html).toContain('aria-label="Use your full wallet balance, 5 tUSDC"');
  });

  it("disables the Deposit submit button with explicit reasons for invalid states", () => {
    const cases: Array<[Partial<DepositFormProps>, string]> = [
      [{ account: undefined }, "Connect the vault owner&#x27;s wallet to deposit."],
      [{ onChain: false }, "Switch your wallet to Hedera testnet to deposit."],
      [{ initialAmount: "0" }, "Enter an amount greater than zero."],
      [{ initialAmount: "10" }, "Amount exceeds your wallet balance of 5 tUSDC."],
      [
        {
          initialSelection: "custom",
          customAddress: UNWHITELISTED,
          onCustomAddressChange: () => {},
          customToken: { address: UNWHITELISTED, symbol: "BAD", decimals: 18, allowed: false, configured: false, walletBalance: 10n ** 18n },
        },
        "BAD is not on this vault&#x27;s whitelist.",
      ],
    ];

    for (const [override, expectedReason] of cases) {
      const html = renderToStaticMarkup(React.createElement(DepositForm, baseFormProps(override)));
      expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>.*Deposit<\/button>/);
      expect(html).toContain(expectedReason);
    }
  });

  it("shows whitelist guidance for unwhitelisted tokens and renders balance-based 25%, 50%, and Max presets (P3)", () => {
    const unwhitelisted: DepositAssetOption = {
      ...whitelistedUsdc,
      allowed: false,
      configured: true,
      walletBalance: 35_000_000n,
    };
    const htmlUnwhitelisted = renderToStaticMarkup(React.createElement(DepositForm, baseFormProps({ tokens: [unwhitelisted] })));
    expect(htmlUnwhitelisted).toContain("Set permissions to whitelist it");
    expect(htmlUnwhitelisted).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>.*Deposit<\/button>/);

    // Small 0.001 WETH balance still gets enabled 25%, 50%, and Max presets (fixes audit P3).
    const smallWeth: DepositAssetOption = {
      address: hedera.tokens[1].address,
      symbol: "WETH",
      decimals: 18,
      allowed: true,
      vaultBalance: 0n,
      walletBalance: 1_000_000_000_000_000n,
    };
    expect(buildDepositPercentPresets(smallWeth)).toEqual([
      { id: "25", label: "25%", rawAmount: 250_000_000_000_000n, inputValue: "0.00025" },
      { id: "50", label: "50%", rawAmount: 500_000_000_000_000n, inputValue: "0.0005" },
      { id: "100", label: "Max", rawAmount: 1_000_000_000_000_000n, inputValue: "0.001" },
    ]);
    expect(buildDepositPercentPresets({ decimals: 6, walletBalance: 35_000_000n }).map((p) => p.inputValue)).toEqual([
      "8.75",
      "17.5",
      "35",
    ]);
    expect(buildDepositPercentPresets({ decimals: 6, walletBalance: 0n }).every((p) => p.inputValue === undefined)).toBe(true);

    const htmlWeth = renderToStaticMarkup(
      React.createElement(
        DepositForm,
        baseFormProps({ tokens: [smallWeth], initialSelection: smallWeth.address, initialAmount: "0.0005" }),
      ),
    );
    expect(htmlWeth).toMatch(/<button[^>]*aria-label="Fill 25% of your wallet balance, 0\.00025 WETH"[^>]*>25%<\/button>/);
    expect(htmlWeth).toMatch(/<button[^>]*aria-label="Fill 50% of your wallet balance, 0\.0005 WETH"[^>]*>50%<\/button>/);
    expect(htmlWeth).toMatch(/<button[^>]*aria-label="Use your full wallet balance, 0\.001 WETH"[^>]*>Max<\/button>/);
    expect(htmlWeth).not.toContain("0.01 WETH");
  });

  it("offers optional wallet_watchAsset before the first deposit and builds valid EIP-747 params (C4)", async () => {
    const freshToken: DepositAssetOption = {
      ...whitelistedUsdc,
      vaultBalance: 0n,
    };
    const htmlBeforeFirst = renderToStaticMarkup(React.createElement(DepositForm, baseFormProps({ tokens: [freshToken] })));
    expect(htmlBeforeFirst).toContain("Add tUSDC to your wallet");
    expect(htmlBeforeFirst).toContain("Optional before your first deposit");

    // Hidden once the vault already holds this token.
    const htmlAfterDeposit = renderToStaticMarkup(React.createElement(DepositForm, baseFormProps({ tokens: [whitelistedUsdc] })));
    expect(htmlAfterDeposit).not.toContain("Add tUSDC to your wallet");

    expect(buildWatchAssetParams(freshToken)).toEqual({
      method: "wallet_watchAsset",
      params: {
        type: "ERC20",
        options: {
          address: TUSDC,
          symbol: "tUSDC",
          decimals: 6,
        },
      },
    });

    const providerAdded = { request: vi.fn().mockResolvedValue(true) };
    expect(await requestWatchAsset(providerAdded, freshToken)).toBe("added");
    expect(providerAdded.request).toHaveBeenCalledWith(buildWatchAssetParams(freshToken));

    const providerRejected = { request: vi.fn().mockRejectedValue({ code: 4001 }) };
    expect(await requestWatchAsset(providerRejected, freshToken)).toBe("dismissed");

    const providerFalse = { request: vi.fn().mockResolvedValue(false) };
    expect(await requestWatchAsset(providerFalse, freshToken)).toBe("dismissed");

    expect(await requestWatchAsset(undefined, freshToken)).toBe("unavailable");
  });

  it("calls deposit prepare and simulate in sequence and reports pass/revert outcomes", async () => {
    const preview = buildDeposit({
      chainId: 296,
      vault: VAULT,
      account: OWNER,
      asset: { kind: "erc20", address: TUSDC, symbol: "tUSDC", decimals: 6, allowed: true },
      amount: "1",
    });

    const prepare = vi.fn().mockResolvedValue(preview);
    const simulateOk = vi.fn().mockResolvedValue(undefined);
    const ok = await submitDepositReview({ prepare, simulate: simulateOk, tokenAddress: TUSDC, amount: "1" });
    expect(prepare).toHaveBeenCalledWith({ kind: "erc20", address: TUSDC }, "1");
    expect(simulateOk).toHaveBeenCalledWith(preview);
    expect(ok).toEqual({ preview, simulation: { ok: true } });

    const simulateFail = vi.fn().mockRejectedValue(new Error("ERC20InsufficientBalance"));
    const failed = await submitDepositReview({ prepare, simulate: simulateFail, tokenAddress: TUSDC, amount: "1" });
    expect(failed.preview).toBe(preview);
    expect(failed.simulation.ok).toBe(false);
    if (!failed.simulation.ok) expect(failed.simulation.error).toContain("ERC20InsufficientBalance");
  });

  it("runs prepare, then simulate, and only then send", async () => {
    const preview = buildDeposit({
      chainId: 296,
      vault: VAULT,
      account: OWNER,
      asset: { kind: "erc20", address: TUSDC, symbol: "tUSDC", decimals: 6, allowed: true },
      amount: "1",
    });
    const calls: string[] = [];
    const prepare = vi.fn(async () => {
      calls.push("prepare");
      return preview;
    });
    const simulate = vi.fn(async () => {
      calls.push("simulate");
    });
    const send = vi.fn(async () => {
      calls.push("send");
      return "0x01" as const;
    });

    const review = await submitDepositReview({ prepare, simulate, tokenAddress: TUSDC, amount: "1" });
    expect(calls).toEqual(["prepare", "simulate"]);
    expect(send).not.toHaveBeenCalled();

    await sendReviewedDeposit({ preview: review.preview, simulationOk: review.simulation.ok }, send);
    expect(calls).toEqual(["prepare", "simulate", "send"]);
    expect(send).toHaveBeenCalledWith(preview);
  });

  it("refuses to send a deposit whose simulation did not pass", async () => {
    const preview = buildDeposit({
      chainId: 296,
      vault: VAULT,
      account: OWNER,
      asset: { kind: "erc20", address: TUSDC, symbol: "tUSDC", decimals: 6, allowed: true },
      amount: "1",
    });
    const send = vi.fn();
    const review = await submitDepositReview({
      prepare: vi.fn().mockResolvedValue(preview),
      simulate: vi.fn().mockRejectedValue(new Error("reverted")),
      tokenAddress: TUSDC,
      amount: "1",
    });
    await expect(sendReviewedDeposit({ preview: review.preview, simulationOk: review.simulation.ok }, send)).rejects.toThrow(
      "Simulate this exact deposit successfully before signing.",
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("decodes the exact recipient and raw amount from the reviewed calldata", () => {
    const preview = buildDeposit({
      chainId: 296,
      vault: VAULT,
      account: OWNER,
      asset: { kind: "erc20", address: TUSDC, symbol: "tUSDC", decimals: 6, allowed: true },
      amount: "100",
    });
    expect(decodeDepositCall(preview)).toEqual({ recipient: VAULT, rawAmount: 100_000_000n, matchesReview: true });
    expect(decodeDepositCall({ ...preview, amount: 1n })?.matchesReview).toBe(false);
    expect(decodeDepositCall({ ...preview, vault: OTHER })?.matchesReview).toBe(false);
    expect(decodeDepositCall({ ...preview, data: "0x" })).toBeUndefined();
  });

  it("renders probe-aware allow-with-price-check-off copy for guarded vs plain testnet vs plain mainnet vaults", () => {
    const plainHedera = renderToStaticMarkup(
      React.createElement(AllowTokenReviewSummary, {
        symbol: "tWBTC",
        vaultName: "Demo Barn",
        config: hederaTestnetConfig,
        priceCheckOff: true,
        hasGuardedAdapter: false,
      }),
    );
    expect(plainHedera).toContain(CHAINLINK_OFF_PLAIN_TESTNET_LINE.replace("'", "&#x27;"));
    expect(plainHedera).not.toContain(CHAINLINK_OFF_GUARDED_LINE);

    const plainMainnet = renderToStaticMarkup(
      React.createElement(AllowTokenReviewSummary, {
        symbol: "AAPLc",
        vaultName: "Mainnet Barn",
        config: baseConfig,
        priceCheckOff: true,
        hasGuardedAdapter: false,
      }),
    );
    expect(plainMainnet).toContain(CHAINLINK_OFF_PLAIN_MAINNET_LINE.replace("'", "&#x27;"));
    expect(plainMainnet).not.toContain(CHAINLINK_OFF_GUARDED_LINE);

    const guardedBase = renderToStaticMarkup(
      React.createElement(AllowTokenReviewSummary, {
        symbol: "AAPLc",
        vaultName: "Mainnet Barn",
        config: baseConfig,
        priceCheckOff: true,
        hasGuardedAdapter: true,
      }),
    );
    expect(guardedBase).toContain(CHAINLINK_OFF_GUARDED_LINE);
  });
});
