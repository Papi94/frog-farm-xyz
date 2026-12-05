import type { Address, Hex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { baseConfig, baseSepoliaConfig, hederaConfig, hederaTestnetConfig } from "@/config/chains";
import { configWarnings, optionalDripUrl, optionalTurnstileSiteKey } from "@/config/env";
import {
  dripConfig,
  dripErrorMessage,
  fetchDripStatus,
  formatDripAmountLabel,
  formatDripOffer,
  formatNativeBalance,
  generateIdempotencyKey,
  isRetryableDripError,
  needsVaultCreationFunds,
  parseDripPostResponse,
  parseDripStatus,
  parseRecipientAddress,
  requestDrip,
} from "./drip";

const ACCOUNT = "0x1111111111111111111111111111111111111111" as Address;
const TUSDC_CONTRACT = "0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb" as Address;
const TWBTC_CONTRACT = "0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1" as Address;
const TX_HBAR = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Hex;
const TX_USDC = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Hex;
const TX_WBTC = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as Hex;
const DRIP_URL = "https://drip-hedera.frogfarm.xyz";
const SITE_KEY = "0x4AAAAAAGgHKDL-IhJcRN-d";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("drip configuration", () => {
  it("defaults to live Hedera testnet drip, keeps Base Sepolia on contract fallback, and never enables on mainnets", async () => {
    vi.stubEnv("NEXT_PUBLIC_DRIP_URL_296", undefined);
    vi.stubEnv("NEXT_PUBLIC_DRIP_TURNSTILE_SITE_KEY_296", undefined);
    vi.stubEnv("NEXT_PUBLIC_DRIP_URL_84532", undefined);
    const { getChainConfig } = await import("@/config/chains");
    expect(getChainConfig(296)?.drip).toEqual({
      url: DRIP_URL,
      turnstileSiteKey: SITE_KEY,
    });
    expect(getChainConfig(84532)?.drip).toBeUndefined();
    expect(getChainConfig(295)?.drip).toBeUndefined();
    expect(getChainConfig(8453)?.drip).toBeUndefined();
    expect(dripConfig({ ...hederaConfig, drip: { url: DRIP_URL } })).toBeUndefined();
    expect(dripConfig({ ...baseConfig, drip: { url: DRIP_URL } })).toBeUndefined();
  });

  it("supports explicit disable via 'off' and validates URLs and site keys without leaking malformed values", async () => {
    expect(optionalDripUrl(296, "off", DRIP_URL)).toBeUndefined();
    expect(optionalDripUrl(296, "", DRIP_URL)).toBe(DRIP_URL);
    expect(optionalDripUrl(296, ` ${DRIP_URL}/ `)).toBe(DRIP_URL);
    for (const bad of ["javascript:alert(1)", "https://user:pass@drip.test", "https://drip.test?x=1", "https://drip.test#frag"]) {
      expect(optionalDripUrl(296, bad)).toBeUndefined();
      expect(configWarnings.at(-1)).toContain("NEXT_PUBLIC_DRIP_URL_296");
      expect(configWarnings.at(-1)).not.toContain(bad);
    }

    expect(optionalTurnstileSiteKey(296, " 0x4AAAAAAAtestkey ")).toBe("0x4AAAAAAAtestkey");
    expect(optionalTurnstileSiteKey(296, "bad key with spaces")).toBeUndefined();
    expect(configWarnings.at(-1)).toContain("NEXT_PUBLIC_DRIP_TURNSTILE_SITE_KEY_296");
    expect(configWarnings.at(-1)).not.toContain("bad key with spaces");

    vi.stubEnv("NEXT_PUBLIC_DRIP_URL_296", "off");
    const { getChainConfig } = await import("@/config/chains");
    expect(getChainConfig(296)?.drip).toBeUndefined();
  });
});

describe("checksum-tolerant address validation and idempotency keys", () => {
  it("accepts lowercase, uppercase, and bad-checksum mixed-case 0x addresses and rejects invalid or zero values", () => {
    const valid = "0x6b78579c70ea83507a79FC7c8ca881c7aC19272F";
    const badChecksum = "0x6b78579c70ea83507a79fc7c8ca881c7ac19272F";
    const lower = valid.toLowerCase();
    const upper = `0x${valid.slice(2).toUpperCase()}`;

    for (const candidate of [valid, badChecksum, lower, upper, `  ${badChecksum}  `]) {
      expect(parseRecipientAddress(candidate)).toEqual({ valid: true, address: valid });
    }
    expect(parseRecipientAddress("   ")).toEqual({ valid: false, empty: true });
    expect(parseRecipientAddress("0x0000000000000000000000000000000000000000")).toMatchObject({ valid: false, empty: false });
    expect(parseRecipientAddress("0x1234")).toMatchObject({ valid: false, empty: false });
    expect(parseRecipientAddress("not-an-address")).toMatchObject({ valid: false, empty: false });
  });

  it("generates valid idempotency keys matching the PR #70 format", () => {
    const a = generateIdempotencyKey();
    const b = generateIdempotencyKey();
    expect(a).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(b).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(a).not.toBe(b);
  });
});

describe("needsVaultCreationFunds and formatting", () => {
  it("triggers only on Hedera testnet with drip enabled when wallet has under 6 HBAR", () => {
    const hederaWithoutDrip = { ...hederaTestnetConfig, drip: undefined };
    const sixHbar = 6n * 10n ** 18n;
    expect(needsVaultCreationFunds(hederaTestnetConfig, sixHbar - 1n)).toBe(true);
    expect(needsVaultCreationFunds(hederaTestnetConfig, 0n)).toBe(true);
    expect(needsVaultCreationFunds(hederaTestnetConfig, sixHbar)).toBe(false);
    expect(needsVaultCreationFunds(hederaTestnetConfig, undefined)).toBe(false);
    expect(needsVaultCreationFunds(hederaWithoutDrip, 0n)).toBe(false);
    expect(needsVaultCreationFunds({ ...baseSepoliaConfig, drip: { url: DRIP_URL } }, 0n)).toBe(false);
  });

  it("formats native HBAR balances and PR #70 drip offer lines cleanly", () => {
    expect(formatNativeBalance(250_000_000_000_000_000n, hederaTestnetConfig)).toBe("0.25 HBAR");
    expect(formatNativeBalance(20n * 10n ** 18n, hederaTestnetConfig)).toBe("20 HBAR");
    expect(formatDripAmountLabel({ asset: "tUSDC", amount: "1000.00" })).toBe("1,000 tUSDC");
    expect(
      formatDripOffer(
        [
          { asset: "HBAR", amount: "20" },
          { asset: "tUSDC", amount: "1000", contract: TUSDC_CONTRACT },
          { asset: "tWBTC", amount: "0.01", contract: TWBTC_CONTRACT },
        ],
        86_400n,
      ),
    ).toBe("Get 20 HBAR, 1,000 tUSDC, and 0.01 tWBTC to try Frog Farm. Once a day. No wallet signature needed.");
  });
});

describe("PR #70 drip API client and error catalog", () => {
  it("fetches and parses GET /v1/drip/status with amounts, contract addresses, turnstileSiteKey, eligibility, and lastDrip", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe(`${DRIP_URL}/v1/drip/status?address=${encodeURIComponent(ACCOUNT)}`);
      return new Response(
        JSON.stringify({
          enabled: true,
          chainId: 296,
          cooldownSeconds: 86400,
          amounts: [
            { asset: "HBAR", amount: "20", rawAmount: "20000000000000000000", decimals: 18 },
            { asset: "tUSDC", contract: TUSDC_CONTRACT, amount: "1000", rawAmount: "1000000000", decimals: 6 },
            { asset: "tWBTC", contract: TWBTC_CONTRACT, amount: "0.01", rawAmount: "1000000", decimals: 8 },
          ],
          turnstileSiteKey: SITE_KEY,
          address: ACCOUNT,
          eligible: false,
          eligibleReason: "address-cooldown",
          nextEligibleAt: "2026-12-06T12:00:00Z",
          lastDrip: {
            id: "drip_5f0c",
            status: "confirmed",
            address: ACCOUNT,
            newAccount: true,
            createdAt: "2026-12-05T12:00:00Z",
            nextEligibleAt: "2026-12-06T12:00:00Z",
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
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const status = await fetchDripStatus(hederaTestnetConfig, ACCOUNT, { fetch: fetchMock as unknown as typeof fetch });
    expect(status.enabled).toBe(true);
    expect(status.chainId).toBe(296);
    expect(status.turnstileSiteKey).toBe(SITE_KEY);
    expect(status.amounts.map((a) => [a.asset, a.contract])).toEqual([
      ["HBAR", undefined],
      ["tUSDC", TUSDC_CONTRACT],
      ["tWBTC", TWBTC_CONTRACT],
    ]);
    expect(status.eligible).toBe(false);
    expect(status.eligibleReason).toBe("address-cooldown");
    expect(status.lastDrip?.id).toBe("drip_5f0c");
    expect(status.lastDrip?.transfers[0].hashscanUrl).toBe(`https://hashscan.io/testnet/transaction/${TX_HBAR}`);

    const disabled = parseDripStatus({ enabled: false, reason: "paused", chainId: 296, cooldownSeconds: 86400, amounts: [] });
    expect(disabled.enabled).toBe(false);
    expect(disabled.reason).toBe("paused");
  });

  it("posts POST /v1/drip {address, turnstileToken, idempotencyKey} and handles 200, 202 pending, and untrusted URLs", async () => {
    const key = "12345678-1234-4123-8123-1234567890ab";
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(`${DRIP_URL}/v1/drip`);
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({
        address: ACCOUNT,
        turnstileToken: "tok_abc",
        idempotencyKey: key,
      });
      return new Response(
        JSON.stringify({
          id: "drip_1",
          status: "confirmed",
          address: ACCOUNT,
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
              contract: TUSDC_CONTRACT,
              amount: "1000",
              status: "confirmed",
              txHash: TX_USDC,
              hashscanUrl: "https://evil.example/phish",
            },
            {
              asset: "tWBTC",
              contract: TWBTC_CONTRACT,
              amount: "0.01",
              status: "confirmed",
              txHash: TX_WBTC,
              hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_WBTC}`,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json", "Idempotent-Replay": "true" } },
      );
    });

    const sent = await requestDrip(
      hederaTestnetConfig,
      { address: ACCOUNT, turnstileToken: "tok_abc", idempotencyKey: key },
      { fetch: fetchMock as unknown as typeof fetch },
    );
    expect(sent.ok).toBe(true);
    if (sent.ok) {
      expect(sent.httpStatus).toBe(200);
      expect(sent.idempotentReplay).toBe(true);
      expect(sent.drip.status).toBe("confirmed");
      expect(sent.drip.transfers[0].hashscanUrl).toBe(`https://hashscan.io/testnet/transaction/${TX_HBAR}`);
      // Untrusted non-hashscan URL is rejected cleanly
      expect(sent.drip.transfers[1].hashscanUrl).toBeUndefined();
      expect(sent.drip.transfers[1].contract).toBe(TUSDC_CONTRACT);
    }

    const pending = parseDripPostResponse(
      {
        id: "drip_2",
        status: "pending",
        transfers: [
          { asset: "HBAR", amount: "20", status: "confirmed", txHash: TX_HBAR },
          { asset: "tUSDC", contract: TUSDC_CONTRACT, amount: "1000", status: "sent", txHash: TX_USDC },
          { asset: "tWBTC", contract: TWBTC_CONTRACT, amount: "0.01", status: "planned" },
        ],
      },
      202,
    );
    expect(pending.ok).toBe(true);
    if (pending.ok) {
      expect(pending.httpStatus).toBe(202);
      expect(pending.drip.status).toBe("pending");
      expect(pending.drip.transfers.map((t) => t.status)).toEqual(["confirmed", "sent", "planned"]);
    }
  });

  it("says which claim limit hit: the wallet, or the network", () => {
    expect(dripErrorMessage("address-cooldown")).toBe("This wallet already received test funds today. Try again later.");
    expect(dripErrorMessage("ip-cooldown")).toBe("Too many claims from this network today. Try again later.");
    expect(dripErrorMessage("ip-cooldown", { retryAfterSeconds: 3600 })).toMatch(/^Too many claims from this network today\. Try again in /);
  });

  it("maps every PR #70 error code (400, 403, 409, 429, 502, 503) to short plain copy without banned words", () => {
    const codes = [
      "bad-request",
      "invalid-address",
      "turnstile-failed",
      "refused-address",
      "contract-address",
      "cors-not-allowed",
      "idempotency-mismatch",
      "address-cooldown",
      "ip-cooldown",
      "cap-reached",
      "drip-failed",
      "drip-unknown",
      "drip-reverted",
      "disabled",
      "paused",
      "low-balance",
      "pool-empty",
      "busy",
      "chain-unavailable",
      "gas-price-high",
      "gas-too-high",
      "turnstile-unavailable",
      "unavailable",
    ];
    for (const code of codes) {
      const text = dripErrorMessage(code, { nextEligibleAt: 1_800_086_400n, retryAfterSeconds: 60 });
      expect(text.length, code).toBeGreaterThan(10);
      expect(text, code).not.toMatch(/[()—–]/);
      expect(text, code).not.toMatch(/\bsafe(?:ly)?\b/i);
    }

    expect(isRetryableDripError("drip-failed")).toBe(true);
    expect(isRetryableDripError("drip-unknown")).toBe(false);
    expect(isRetryableDripError("drip-reverted")).toBe(false);
    expect(isRetryableDripError("busy")).toBe(true);
    expect(isRetryableDripError("turnstile-failed")).toBe(false);
    expect(isRetryableDripError("address-cooldown")).toBe(false);
    expect(isRetryableDripError("idempotency-mismatch")).toBe(false);

    const err429 = parseDripPostResponse(
      {
        error: "address-cooldown",
        message: "raw",
        retryAfterSeconds: 3600,
        nextEligibleAt: "2027-01-16T08:00:00Z",
      },
      429,
    );
    expect(err429.ok).toBe(false);
    if (!err429.ok) {
      expect(err429.error).toBe("address-cooldown");
      expect(err429.message).toContain("Come back after Jan 16, 2027 · 08:00 UTC.");
    }

    const err502 = parseDripPostResponse({ error: "drip-failed", message: "rpc down" }, 502);
    expect(err502.ok).toBe(false);
    if (!err502.ok) {
      expect(err502.error).toBe("drip-failed");
      expect(err502.message).toBe("The transfers could not be sent and nothing was paid. You can try again.");
    }

    const err502Unknown = parseDripPostResponse(
      {
        error: "drip-unknown",
        message: "unknown",
        nextEligibleAt: "2027-01-16T08:00:00Z",
        drip: {
          id: "drip_unk_all",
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
      },
      502,
    );
    expect(err502Unknown.ok).toBe(false);
    if (!err502Unknown.ok) {
      expect(err502Unknown.error).toBe("drip-unknown");
      expect(err502Unknown.message).toBe(
        "Your test funds may have arrived. Check the links below. This address is in cooldown until Jan 16, 2027 · 08:00 UTC.",
      );
      expect(err502Unknown.drip?.status).toBe("unknown");
      expect(err502Unknown.drip?.transfers[0].status).toBe("unknown");
    }

    const err502Reverted = parseDripPostResponse(
      {
        error: "drip-reverted",
        message: "reverted",
        nextEligibleAt: "2027-01-16T08:00:00Z",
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
      },
      502,
    );
    expect(err502Reverted.ok).toBe(false);
    if (!err502Reverted.ok) {
      expect(err502Reverted.error).toBe("drip-reverted");
      expect(err502Reverted.message).toBe(
        "The transfers reverted on-chain and nothing was paid. Come back after Jan 16, 2027 · 08:00 UTC.",
      );
      expect(err502Reverted.drip?.status).toBe("reverted");
    }

    const partialUnknown = parseDripPostResponse(
      {
        id: "drip_unk",
        status: "partial",
        transfers: [
          { asset: "HBAR", amount: "20", status: "confirmed", txHash: TX_HBAR },
          {
            asset: "tUSDC",
            contract: TUSDC_CONTRACT,
            amount: "1000",
            status: "unknown",
            txHash: TX_USDC,
            hashscanUrl: `https://hashscan.io/testnet/transaction/${TX_USDC}`,
          },
        ],
      },
      200,
    );
    expect(partialUnknown.ok).toBe(true);
    if (partialUnknown.ok) {
      expect(partialUnknown.drip.transfers[1].status).toBe("unknown");
      expect(partialUnknown.drip.transfers[1].hashscanUrl).toBe(`https://hashscan.io/testnet/transaction/${TX_USDC}`);
    }

    const waf429 = parseDripPostResponse(undefined, 429, { retryAfterHeader: "30" });
    expect(waf429.ok).toBe(false);
    if (!waf429.ok) {
      expect(waf429.message).toContain("30s");
    }
  });

  it("parses transfer signed tx lists in oldest-first order, deduplicates hashes, and strips non-HashScan URLs", () => {
    const tx1 = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const tx2 = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const tx3 = "0x3333333333333333333333333333333333333333333333333333333333333333";

    const parsed = parseDripPostResponse(
      {
        error: "drip-unknown",
        message: "unknown",
        nextEligibleAt: "2027-01-16T08:00:00Z",
        drip: {
          id: "drip_resigned",
          status: "unknown",
          transfers: [
            {
              asset: "HBAR",
              amount: "20",
              status: "unknown",
              txHash: tx3,
              hashscanUrl: `https://hashscan.io/testnet/transaction/${tx3}`,
              signed: [
                { txHash: tx1, hashscanUrl: `https://hashscan.io/testnet/transaction/${tx1}` },
                { txHash: tx1, hashscanUrl: `https://hashscan.io/testnet/transaction/${tx1}` },
                { txHash: tx2, hashscanUrl: "https://evil.example/tx/2" },
                { txHash: "not-a-hash", hashscanUrl: `https://hashscan.io/testnet/transaction/${tx3}` },
                { txHash: tx3, hashscanUrl: `https://hashscan.io/testnet/transaction/${tx3}` },
              ],
            },
          ],
        },
      },
      502,
    );

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      const signed = parsed.drip?.transfers[0].signed;
      expect(signed).toEqual([
        { txHash: tx1, hashscanUrl: `https://hashscan.io/testnet/transaction/${tx1}` },
        { txHash: tx2, hashscanUrl: undefined },
        { txHash: tx3, hashscanUrl: `https://hashscan.io/testnet/transaction/${tx3}` },
      ]);
    }
  });

  it("rejects malformed 200 status payloads missing enabled or address eligibility so UI renders unavailable", async () => {
    expect(() => parseDripStatus({})).toThrow(/enabled/i);
    expect(() => parseDripStatus({ ok: true })).toThrow(/enabled/i);
    expect(() => parseDripStatus({ enabled: "true" })).toThrow(/enabled/i);
    expect(() => parseDripStatus({ enabled: true, eligible: "yes" })).toThrow(/eligible/i);
    expect(() => parseDripStatus({ enabled: true }, { expectAddressEligibility: true })).toThrow(/eligibility/i);
    // Disabled status without eligible is valid even when querying an address
    expect(parseDripStatus({ enabled: false, reason: "paused" }, { expectAddressEligibility: true }).enabled).toBe(false);

    const malformedFetch = (async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof globalThis.fetch;
    await expect(fetchDripStatus(hederaTestnetConfig, ACCOUNT, { fetch: malformedFetch })).rejects.toThrow(/enabled/i);

    const missingEligibleFetch = (async () =>
      new Response(JSON.stringify({ enabled: true, amounts: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof globalThis.fetch;
    await expect(fetchDripStatus(hederaTestnetConfig, ACCOUNT, { fetch: missingEligibleFetch })).rejects.toThrow(
      /eligibility/i,
    );
  });
});
