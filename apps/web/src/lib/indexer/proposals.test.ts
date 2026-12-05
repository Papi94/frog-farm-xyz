import { QueryClient } from "@tanstack/react-query";
import type { Address } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import sampleProposalsAll from "../../../../../schemas/examples/indexer/proposals.v1/valid/every-status.json";
import sampleProposalsFirstPage from "../../../../../schemas/examples/indexer/proposals.v1/valid/first-page.json";
import sampleProposalsPending from "../../../../../schemas/examples/indexer/proposals.v1/valid/pending.json";
import byoVectors from "../../../../../schemas/byo/vectors.json";
import { rememberSession } from "@/lib/auth/session";
import { clearGatedQueries } from "@/lib/auth/useWalletSession";
import { decodeFragment, encodeProposalRequestFragment, type ProposalRequestWire } from "@/lib/byo/bundle";
import { verifyProposalRequest } from "@/lib/byo/verify";
import {
  describeProposalStatus,
  isProposalsSnapshotStale,
  mergeProposalPages,
  PROPOSALS_POLL_MS,
  PROPOSALS_STALE_MS,
  proposalsRefetchInterval,
  readOwnerIndexedVaults,
  readVaultProposals,
  sortProposalsForInbox,
  summarizePendingRequests,
  type ProposalsPage,
  type ProposalsSnapshot,
} from "./proposals";

const config = { id: 296, indexerUrl: "https://indexer.example" };
const vault = sampleProposalsAll.vault as Address;
const otherVault: Address = "0x4444444444444444444444444444444444444444";
const alice: Address = "0xd843eE1009D1Aeb45B2e7d36879f4844539eCcF6";
const bob: Address = "0x00000000000000000000000000000000000000Bb";
const statusOk = { chainId: config.id, factory: vault, startBlock: 1, indexedBlock: 43922302, vaults: 2 };
const signal = new AbortController().signal;

const allPage = sampleProposalsAll as unknown as ProposalsPage;
const pendingPage = sampleProposalsPending as unknown as ProposalsPage;
const firstPage = sampleProposalsFirstPage as unknown as ProposalsPage;

afterEach(() => {
  vi.unstubAllGlobals();
  rememberSession(config.indexerUrl, undefined);
});

describe("proposals status mapping and ordering", () => {
  it("sorts pending first, then executed, superseded, and expired", () => {
    const sorted = sortProposalsForInbox(allPage.items);
    expect(sorted.map((item) => item.status)).toEqual([
      "pending",
      "executed",
      "superseded",
      "expired",
    ]);
  });

  it("sorts newest proposals first within the same status and deduplicates across pages", () => {
    const newerPending = {
      ...pendingPage.items[0]!,
      id: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const,
      receivedAt: "1796400999",
      nonce: "9",
    };
    const merged = mergeProposalPages([
      { ...pendingPage, items: [pendingPage.items[0]!, newerPending] },
      pendingPage,
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]?.id).toBe(newerPending.id);
    expect(merged[1]?.id).toBe(pendingPage.items[0]?.id);
  });

  it("maps every proposal status to plain copy without forbidden patterns", () => {
    const statuses = ["pending", "executed", "superseded", "expired"] as const;
    for (const status of statuses) {
      const info = describeProposalStatus(status);
      expect(info.status).toBe(status);
      expect(info.label.length).toBeGreaterThan(0);
      expect(info.meaning.length).toBeGreaterThan(15);
      expect(info.meaning).not.toMatch(/[()—–]|\bsafe(?:ly)?\b|\brecommended\b|\bAPY\b|\bAI\b/i);
    }
    expect(describeProposalStatus("pending").actionLabel).toBe("Review request");
    expect(describeProposalStatus("executed").actionLabel).toBe("Inspect request");
  });
});

describe("pending request count and gated aggregation", () => {
  const availableSnap = (data: ProposalsPage): ProposalsSnapshot => ({
    status: "available",
    data,
    requestKey: "296:omit:https://indexer.example",
    indexedBlock: 43922302,
    view: "ungated",
    fetchedAtMs: 1_000,
  });

  it("returns none when no vaults have pending requests", () => {
    expect(summarizePendingRequests([])).toEqual({ kind: "none" });
    expect(
      summarizePendingRequests([
        {
          chainId: 296,
          chainName: "Hedera testnet",
          vault,
          snapshot: availableSnap({ ...pendingPage, items: [] }),
        },
        {
          chainId: 84532,
          chainName: "Base Sepolia",
          vault: otherVault,
          snapshot: { status: "unknown-vault", message: "unknown" },
        },
      ]),
    ).toEqual({ kind: "none" });
  });

  it("sums pending requests across vaults and chains and flags truncated pages", () => {
    const twoItemPending: ProposalsPage = {
      ...pendingPage,
      items: [
        pendingPage.items[0]!,
        {
          ...pendingPage.items[0]!,
          id: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          nonce: "4",
        },
      ],
    };

    const summary = summarizePendingRequests([
      { chainId: 296, chainName: "Hedera testnet", vault, snapshot: availableSnap(twoItemPending) },
      { chainId: 84532, chainName: "Base Sepolia", vault: otherVault, snapshot: availableSnap(pendingPage) },
    ]);

    expect(summary).toEqual({
      kind: "count",
      count: 3,
      truncated: false,
      label: "3",
      byChain: [
        { chainId: 296, chainName: "Hedera testnet", count: 2, vault },
        { chainId: 84532, chainName: "Base Sepolia", count: 1, vault: otherVault },
      ],
    });

    const truncatedSummary = summarizePendingRequests([
      {
        chainId: 296,
        chainName: "Hedera testnet",
        vault,
        snapshot: availableSnap({ ...firstPage, status: "pending", items: pendingPage.items, nextCursor: "1" }),
      },
    ]);
    expect(truncatedSummary).toMatchObject({ kind: "count", count: 1, truncated: true, label: "1+" });
  });

  it("returns neutral sign-in-required with no fake count on 401 or 403", () => {
    const on401 = summarizePendingRequests([
      { chainId: 296, chainName: "Hedera testnet", vault, snapshot: availableSnap(pendingPage) },
      {
        chainId: 84532,
        chainName: "Base Sepolia",
        vault: otherVault,
        snapshot: { status: "sign-in-required", message: "Sign in to see requests." },
      },
    ]);
    expect(on401).toEqual({
      kind: "sign-in-required",
      reason: "sign-in-required",
      label: "Sign in to see requests",
      gatedVaults: [{ chainId: 84532, chainName: "Base Sepolia", vault: otherVault }],
    });

    const on403 = summarizePendingRequests([
      {
        chainId: 296,
        chainName: "Hedera testnet",
        vault,
        snapshot: { status: "not-vault-owner", message: "Sign in with the vault owner wallet." },
      },
    ]);
    expect(on403).toEqual({
      kind: "sign-in-required",
      reason: "not-vault-owner",
      label: "Sign in to see requests",
      gatedVaults: [{ chainId: 296, chainName: "Hedera testnet", vault }],
    });
  });
});

describe("readVaultProposals HTTP gating, ETag/304, polling, and cache purge", () => {
  it("handles 401 sign-in-required, 403 not-vault-owner, 503 owner-check-unavailable, and 404", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json(statusOk))
      .mockResolvedValueOnce(Response.json({ error: "sign-in-required" }, { status: 401 }))
      .mockResolvedValueOnce(Response.json(statusOk))
      .mockResolvedValueOnce(Response.json({ error: "not-vault-owner" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json(statusOk))
      .mockResolvedValueOnce(Response.json({ error: "owner-check-unavailable" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json(statusOk))
      .mockResolvedValueOnce(Response.json({ error: "unknown-vault" }, { status: 404 }))
      .mockResolvedValueOnce(Response.json(statusOk))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(readVaultProposals(config, vault, { status: "pending" }, signal)).resolves.toMatchObject({
      status: "sign-in-required",
    });
    await expect(readVaultProposals(config, vault, { status: "pending" }, signal)).resolves.toMatchObject({
      status: "not-vault-owner",
    });
    await expect(readVaultProposals(config, vault, { status: "all" }, signal)).resolves.toMatchObject({
      status: "owner-check-unavailable",
    });
    await expect(readVaultProposals(config, vault, { status: "all" }, signal)).resolves.toMatchObject({
      status: "unknown-vault",
    });
    await expect(readVaultProposals(config, vault, { status: "all" }, signal)).resolves.toMatchObject({
      status: "not-available",
    });
  });

  it("scopes ETags by session, reuses cached data on 304 with refreshed timestamp, and drops ETag across wallets", async () => {
    const fetchMock = vi
      .fn()
      // 1. Public fetch
      .mockResolvedValueOnce(Response.json(statusOk))
      .mockResolvedValueOnce(Response.json(pendingPage, { headers: { ETag: '"pub-p1"' } }))
      // 2. Public 304
      .mockResolvedValueOnce(Response.json({ ...statusOk, indexedBlock: 43922400 }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      // 3. Signed-in Alice fetch (must NOT reuse pub-p1 ETag)
      .mockResolvedValueOnce(Response.json(statusOk))
      .mockResolvedValueOnce(
        Response.json(pendingPage, { headers: { ETag: '"alice-p1"', "X-Frogfarm-View": "owner" } }),
      )
      // 4. Switched to Bob (must NOT reuse alice-p1 ETag)
      .mockResolvedValueOnce(Response.json(statusOk))
      .mockResolvedValueOnce(Response.json({ error: "not-vault-owner" }, { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);

    const first = await readVaultProposals(config, vault, { status: "pending" }, signal, undefined, 10_000);
    expect(first).toMatchObject({
      status: "available",
      etag: '"pub-p1"',
      view: "ungated",
      sessionAddress: undefined,
      fetchedAtMs: 10_000,
    });
    expect(fetchMock.mock.calls[1]?.[1].credentials).toBe("omit");

    const second = await readVaultProposals(config, vault, { status: "pending" }, signal, first, 25_000);
    expect(second).toMatchObject({
      status: "available",
      etag: '"pub-p1"',
      indexedBlock: 43922400,
      fetchedAtMs: 25_000,
      data: pendingPage,
    });
    expect(fetchMock.mock.calls[3]?.[1].headers).toMatchObject({ "If-None-Match": '"pub-p1"' });

    rememberSession(config.indexerUrl, {
      signedIn: true,
      chainId: 296,
      address: alice,
      expiresAt: "2999-01-01T00:00:00Z",
      csrfToken: "a".repeat(32),
    });
    const asAlice = await readVaultProposals(config, vault, { status: "pending" }, signal, second, 30_000);
    expect(asAlice).toMatchObject({
      status: "available",
      etag: '"alice-p1"',
      view: "owner",
      sessionAddress: alice,
    });
    expect(fetchMock.mock.calls[5]?.[1].credentials).toBe("include");
    expect(fetchMock.mock.calls[5]?.[1].headers).not.toHaveProperty("If-None-Match");

    rememberSession(config.indexerUrl, {
      signedIn: true,
      chainId: 296,
      address: bob,
      expiresAt: "2999-01-01T00:00:00Z",
      csrfToken: "b".repeat(32),
    });
    const asBob = await readVaultProposals(config, vault, { status: "pending" }, signal, asAlice, 35_000);
    expect(asBob).toMatchObject({ status: "not-vault-owner" });
    expect(fetchMock.mock.calls[7]?.[1].headers).not.toHaveProperty("If-None-Match");
  });

  it("polls only while visible, pauses when gated, and flags stale snapshots", () => {
    const avail: ProposalsSnapshot = {
      status: "available",
      data: allPage,
      requestKey: "296:omit:url",
      indexedBlock: 43922302,
      view: "ungated",
      fetchedAtMs: 1_000,
    };

    expect(proposalsRefetchInterval(true, config.indexerUrl, avail)).toBe(PROPOSALS_POLL_MS);
    expect(proposalsRefetchInterval(false, config.indexerUrl, avail)).toBe(false);
    expect(proposalsRefetchInterval(true, undefined, avail)).toBe(false);
    expect(
      proposalsRefetchInterval(true, config.indexerUrl, { status: "sign-in-required", message: "Sign in" }),
    ).toBe(false);
    expect(
      proposalsRefetchInterval(true, config.indexerUrl, { status: "not-vault-owner", message: "Not owner" }),
    ).toBe(false);
    expect(
      proposalsRefetchInterval(true, config.indexerUrl, { status: "unknown-vault", message: "Not found" }),
    ).toBe(PROPOSALS_POLL_MS);

    expect(isProposalsSnapshotStale(1_000, 1_000 + PROPOSALS_STALE_MS, false, false)).toBe(false);
    expect(isProposalsSnapshotStale(1_000, 1_000 + PROPOSALS_STALE_MS + 1, false, false)).toBe(true);
    expect(isProposalsSnapshotStale(1_000, 1_000 + PROPOSALS_STALE_MS + 1, false, true)).toBe(false);
    expect(isProposalsSnapshotStale(1_000, 1_000, true, false)).toBe(true);
  });

  it("discovers owner vaults from GET /v1/owners/{owner}/vaults and filters mismatched owners", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json(statusOk))
      .mockResolvedValueOnce(
        Response.json({
          items: [
            { address: vault, owner: alice },
            { address: otherVault, owner: bob },
            { address: vault.toUpperCase(), owner: alice },
          ],
          total: 3,
          nextCursor: null,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(readOwnerIndexedVaults(config, alice, signal)).resolves.toEqual([vault.toLowerCase()]);
  });

  it("encodes indexer proposal requests into U5 fragments that pass full browser signature verification", async () => {
    for (const item of allPage.items) {
      const fragment = encodeProposalRequestFragment(item.request);
      expect(fragment.startsWith("#")).toBe(true);
      const verified = await verifyProposalRequest(decodeFragment(fragment), allPage.chainId);
      expect(verified.digest).toBe(item.id);
      expect(verified.proposal.nonce).toBe(BigInt(item.nonce));
    }

    const vec = byoVectors.cases.find((c) => c.name === "proposal-permit-change-by-reporter")?.vector;
    expect(vec?.link).toBeDefined();
    const wire = JSON.parse(
      new TextDecoder().decode(decodeFragment(new URL(vec!.link!).hash)),
    ) as ProposalRequestWire;
    const reencoded = encodeProposalRequestFragment(wire);
    const verified = await verifyProposalRequest(decodeFragment(reencoded), byoVectors.chainId);
    expect(verified.proposal.kind).toBe("permit.change");
  });

  it("removes cached proposals immediately when clearGatedQueries runs on sign-out or wallet switch", async () => {
    const queryClient = new QueryClient();
    const key = ["owner-gated", "proposals", "all", 296, config.indexerUrl, vault, 50, `include:${alice.toLowerCase()}`];
    queryClient.setQueryData(key, {
      status: "available",
      data: allPage,
      requestKey: "296:include:url",
      indexedBlock: 43922302,
      sessionAddress: alice,
      view: "owner",
      fetchedAtMs: Date.now(),
    });
    expect(queryClient.getQueryData(key)).toBeDefined();
    await clearGatedQueries(queryClient);
    expect(queryClient.getQueryData(key)).toBeUndefined();
  });
});
