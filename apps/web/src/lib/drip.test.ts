import type { Address, Hex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { baseConfig, baseSepoliaConfig, hederaConfig, hederaTestnetConfig } from "@/config/chains";
import { configWarnings, optionalDripUrl, optionalTurnstileSiteKey } from "@/config/env";
import {
  dripConfig,
  fetchDripStatus,
  formatDripAmountLabel,
  formatDripOffer,
  formatNativeBalance,
  needsVaultCreationFunds,
  parseDripResult,
  parseDripStatus,
  parseRecipientAddress,
  requestDrip,
} from "./drip";

const ACCOUNT = "0x1111111111111111111111111111111111111111" as Address;
const TX_HBAR = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Hex;
const TX_USDC = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Hex;
const TX_WBTC = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as Hex;
const DRIP_URL = "https://drip-hedera.frogfarm.xyz";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("drip configuration flag", () => {
  it("stays off by default until NEXT_PUBLIC_DRIP_URL_<chainId> is set and never enables on mainnets", async () => {
    vi.stubEnv("NEXT_PUBLIC_DRIP_URL_296", undefined);
    vi.stubEnv("NEXT_PUBLIC_DRIP_URL_84532", undefined);
    const { getChainConfig } = await import("@/config/chains");
    expect(getChainConfig(296)?.drip).toBeUndefined();
    expect(getChainConfig(84532)?.drip).toBeUndefined();
    expect(getChainConfig(295)?.drip).toBeUndefined();
    expect(getChainConfig(8453)?.drip).toBeUndefined();
    expect(dripConfig({ ...hederaConfig, drip: { url: DRIP_URL } })).toBeUndefined();
    expect(dripConfig({ ...baseConfig, drip: { url: DRIP_URL } })).toBeUndefined();
  });

  it("validates drip URLs and Turnstile site keys without leaking malformed values", async () => {
    expect(optionalDripUrl(296, "")).toBeUndefined();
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

    vi.stubEnv("NEXT_PUBLIC_DRIP_URL_296", DRIP_URL);
    vi.stubEnv("NEXT_PUBLIC_DRIP_TURNSTILE_SITE_KEY_296", "0x4AAAAAAAtestkey");
    const { getChainConfig } = await import("@/config/chains");
    expect(getChainConfig(296)?.drip).toEqual({
      url: DRIP_URL,
      turnstileSiteKey: "0x4AAAAAAAtestkey",
    });
    expect(getChainConfig(84532)?.drip).toBeUndefined();
  });
});

describe("needsVaultCreationFunds and formatting", () => {
  it("triggers only on Hedera testnet with drip enabled when wallet has under 6 HBAR", () => {
    const hederaWithDrip = { ...hederaTestnetConfig, drip: { url: DRIP_URL } };
    const sixHbar = 6n * 10n ** 18n;
    expect(needsVaultCreationFunds(hederaWithDrip, sixHbar - 1n)).toBe(true);
    expect(needsVaultCreationFunds(hederaWithDrip, 0n)).toBe(true);
    expect(needsVaultCreationFunds(hederaWithDrip, sixHbar)).toBe(false);
    expect(needsVaultCreationFunds(hederaWithDrip, undefined)).toBe(false);
    expect(needsVaultCreationFunds(hederaTestnetConfig, 0n)).toBe(false);
    expect(needsVaultCreationFunds({ ...baseSepoliaConfig, drip: { url: DRIP_URL } }, 0n)).toBe(false);
  });

  it("formats native HBAR balances and API drip offer lines cleanly", () => {
    expect(formatNativeBalance(250_000_000_000_000_000n, hederaTestnetConfig)).toBe("0.25 HBAR");
    expect(formatNativeBalance(20n * 10n ** 18n, hederaTestnetConfig)).toBe("20 HBAR");
    expect(formatDripAmountLabel({ symbol: "tUSDC", amount: "1000.00" })).toBe("1,000 tUSDC");
    expect(
      formatDripOffer(
        [
          { symbol: "HBAR", amount: "20" },
          { symbol: "tUSDC", amount: "1000" },
          { symbol: "tWBTC", amount: "0.01" },
        ],
        86_400n,
      ),
    ).toBe("Get 20 HBAR, 1,000 tUSDC, and 0.01 tWBTC to try Frog Farm. Once a day. No wallet signature needed.");
  });
});

describe("checksum-tolerant address validation", () => {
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
});

describe("drip API client", () => {
  const hederaWithDrip = { ...hederaTestnetConfig, drip: { url: DRIP_URL, turnstileSiteKey: "0x4AAAAAAA" } };

  it("fetches and parses GET /v1/drip/status for eligible, cooldown, and paused responses", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe(`${DRIP_URL}/v1/drip/status?address=${encodeURIComponent(ACCOUNT)}`);
      return new Response(
        JSON.stringify({
          status: "eligible",
          cooldownSeconds: 86400,
          amounts: [
            { symbol: "HBAR", amount: "20" },
            { symbol: "tUSDC", amount: "1000" },
            { symbol: "tWBTC", amount: "0.01" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const eligible = await fetchDripStatus(hederaWithDrip, ACCOUNT, { fetch: fetchMock as unknown as typeof fetch });
    expect(eligible.status).toBe("eligible");
    expect(eligible.amounts).toHaveLength(3);

    const cooldown = parseDripStatus({
      eligible: false,
      nextEligibleAt: "2027-01-16T08:00:00.000Z",
      amounts: [{ symbol: "HBAR", amount: 20 }],
    });
    expect(cooldown.status).toBe("cooldown");
    expect(cooldown.nextEligibleAt).toBe(1_800_086_400n);

    const paused = parseDripStatus({ status: "paused", message: "Refilling testnet treasury." });
    expect(paused.status).toBe("paused");
    expect(paused.message).toBe("Refilling testnet treasury.");
  });

  it("posts POST /v1/drip {address, turnstileToken} and handles sent, partial, cooldown, paused, and failed outcomes", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(`${DRIP_URL}/v1/drip`);
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({
        address: ACCOUNT,
        turnstileToken: "tok_abc",
      });
      return new Response(
        JSON.stringify({
          status: "sent",
          transfers: [
            { symbol: "HBAR", amount: "20", status: "sent", txHash: TX_HBAR },
            { symbol: "tUSDC", amount: "1000", status: "sent", txHash: TX_USDC },
            { symbol: "tWBTC", amount: "0.01", status: "sent", txHash: TX_WBTC },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const sent = await requestDrip(
      hederaWithDrip,
      { address: ACCOUNT, turnstileToken: "tok_abc" },
      { fetch: fetchMock as unknown as typeof fetch },
    );
    expect(sent.status).toBe("sent");
    expect(sent.transfers.map((t) => t.txHash)).toEqual([TX_HBAR, TX_USDC, TX_WBTC]);

    const partial = parseDripResult(
      {
        status: "partially_sent",
        transfers: [
          { symbol: "HBAR", amount: "20", status: "sent", txHash: TX_HBAR },
          { symbol: "tUSDC", amount: "1000", status: "failed", error: "RPC timeout", txHash: "not-a-hash" },
        ],
      },
      207,
    );
    expect(partial.status).toBe("partial");
    expect(partial.transfers[0].txHash).toBe(TX_HBAR);
    expect(partial.transfers[1].txHash).toBeUndefined();
    expect(partial.transfers[1].error).toBe("RPC timeout");

    const cooldown = parseDripResult({ nextEligibleAt: 1_800_086_400 }, 429);
    expect(cooldown.status).toBe("cooldown");
    expect(cooldown.nextEligibleAt).toBe(1_800_086_400n);

    const paused = parseDripResult({ message: "Maintenance window." }, 503);
    expect(paused.status).toBe("paused");
    expect(paused.message).toBe("Maintenance window.");

    const failed = parseDripResult({ error: "Turnstile check failed." }, 403);
    expect(failed.status).toBe("failed");
    expect(failed.message).toBe("Turnstile check failed.");
  });
});
