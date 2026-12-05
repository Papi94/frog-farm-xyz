import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ContractFunctionZeroDataError, type Address, type Hex, type PublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import byoVectors from "../../../../schemas/byo/vectors.json";
import manifest from "../../public/agents/v1/manifest.json";
import { getChainConfig } from "@/config/chains";
import { decodeFragment } from "@/lib/byo/bundle";
import { verifyPairingBundle } from "@/lib/byo/verify";

const hederaConfig = getChainConfig(296)!;
const pinned296 = manifest.chains["296"];
const noop = () => {};

function vectorHash(name: string): string {
  const found = byoVectors.cases.find((item) => item.name === name);
  if (!found?.vector.link) {
    throw new Error(`Missing link vector: ${name}`);
  }
  return new URL(found.vector.link).hash;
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

const mockPublicClient = vi.fn();
const mockSearchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useSearchParams: () => mockSearchParams,
}));

vi.mock("wagmi", () => ({
  useConfig: () => ({}),
  usePublicClient: () => mockPublicClient(),
  useSwitchChain: () => ({ mutate: noop }),
}));

vi.mock("wagmi/actions", () => ({
  getConnection: () => ({ address: undefined, chainId: undefined }),
  sendTransaction: vi.fn(),
}));

vi.mock("@/components/FarmContext", () => ({
  useFarm: () => ({
    config: hederaConfig,
    account: undefined,
    canSign: false,
    pickChain: noop,
    selectVault: noop,
  }),
  useFarmVaults: () => ({ list: [], owned: { isSuccess: false }, checkingRemembered: false }),
  useSelectedVault: () => ({ vault: undefined, explicit: false, fromFactoryScan: false }),
  vaultHref: (base: string, vault?: string) => (vault ? `${base}?vault=${vault}` : base),
}));

vi.mock("@/lib/hooks", () => ({
  useTx: () => ({ state: { status: "idle" }, run: vi.fn(), reset: noop }),
  useVaultState: () => ({ data: undefined }),
  useActivity: () => ({ data: undefined }),
}));

const { PairAgentScreen, PairAgentView, resolvePairScreenReview } = await import("./PairAgentScreen");

function makeSpyClient(opts: {
  factoryVerified: boolean;
  vault: Address;
  owner: Address;
  operator: Address;
  nowSeconds: bigint;
  nextGrantId?: bigint;
  grantActive?: boolean;
  /**
   * The factory's isVault answer. Undefined (the default) models the deployed Hedera testnet factory, which predates
   * isVault: the call returns no data and verifyVaultOrigin falls back to the VaultCreated log scan.
   */
  factoryIsVault?: boolean;
}) {
  const factory = hederaConfig.factory!;
  const deployBlock = hederaConfig.factoryDeployBlock ?? 100n;
  const readContract = vi.fn(async (req: { address: Address; functionName: string }) => {
    if (req.functionName === "isVault") {
      if (req.address !== factory) throw new Error(`isVault read from ${req.address}, not the factory`);
      if (opts.factoryIsVault === undefined) throw new ContractFunctionZeroDataError({ functionName: "isVault" });
      return opts.factoryIsVault;
    }
    if (req.functionName === "nextGrantId") return opts.nextGrantId ?? 2n;
    if (req.functionName === "grantInvalidated") return false;
    if (req.functionName === "getGrant") {
      return {
        operator: opts.operator,
        adapter: pinned296.adapters[0].address as Address,
        tokenIn: pinned296.tokens.tUSDC.address as Address,
        tokenOut: pinned296.tokens.tWBTC.address as Address,
        maxAmountPerTrade: 10_000_000n,
        totalBudget: 30_000_000n,
        spent: 0n,
        expiry: opts.grantActive ? opts.nowSeconds + 3_600n : opts.nowSeconds - 10n,
        revoked: false,
        maxExecutionsPerWindow: 2,
        windowSeconds: 21_600,
        windowStart: 0n,
        executionsInWindow: 0,
      };
    }
    if (req.functionName === "executionsRemaining") return [2n, 0n] as const;
    throw new Error(`Unexpected readContract: ${req.functionName}`);
  });
  const getBlock = vi.fn(async () => ({ timestamp: opts.nowSeconds, number: deployBlock + 5n }));
  const getBalance = vi.fn(async () => 2_000_000_000_000_000_000n);
  const call = vi.fn(async () => ({ data: "0x" as Hex }));
  const getCode = vi.fn(async () => "0x6080" as Hex);
  const getBlockNumber = vi.fn(async () => deployBlock + 5n);
  const getLogs = vi.fn(async () =>
    opts.factoryVerified
      ? [
          {
            removed: false,
            address: factory,
            args: { vault: opts.vault, owner: opts.owner },
            blockNumber: deployBlock + 1n,
            transactionHash: ("0x" + "aa".repeat(32)) as Hex,
          },
        ]
      : [],
  );
  const getChainId = vi.fn(async () => hederaConfig.id);

  return {
    client: {
      getChainId,
      getCode,
      getBlockNumber,
      getLogs,
      readContract,
      getBlock,
      getBalance,
      call,
    } as unknown as PublicClient,
    spies: { getChainId, getCode, getBlockNumber, getLogs, readContract, getBlock, getBalance, call },
  };
}

/**
 * readContract calls made against anything other than the factory's own isVault. The factory read is the origin
 * check itself; any other read (nextGrantId, getGrant, executionsRemaining on the vault) before the origin is verified
 * would break the guarantee that an unverified vault link triggers zero vault contract reads.
 */
function nonOriginReads(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.filter(([req]) => {
    const r = req as { address?: string; functionName?: string };
    return !(r.functionName === "isVault" && r.address === hederaConfig.factory);
  });
}

describe("PairAgentScreen unverified-vault screen-level guard", () => {
  it("blocks an unverified vault link through PairAgentScreen with zero vault contract reads and zero plan data shown", async () => {
    const hash = vectorHash("pairing-with-initial-grant");
    const verified = await verifyPairingBundle(decodeFragment(hash), byoVectors.chainId);
    const owner = "0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9" as Address;

    // 1. Disconnected visitor opening an unverified vault link: factory origin fails first -> blocked, zero vault reads, zero plan data
    const disconnectedSpy = makeSpyClient({
      factoryVerified: false,
      vault: verified.pairing.vault,
      owner,
      operator: verified.pairing.operator,
      nowSeconds: verified.pairing.issuedAt,
      nextGrantId: 999_999n,
      grantActive: true,
    });
    mockPublicClient.mockReturnValue(disconnectedSpy.client);

    // Mounted PairAgentScreen itself on initial render with window.location.hash set shows no plan data and performs zero vault reads
    const originalWindow = globalThis.window;
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { hash },
        sessionStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => {
            store.set(k, v);
          },
          removeItem: (k: string) => {
            store.delete(k);
          },
        },
        history: { replaceState: noop },
        addEventListener: noop,
        removeEventListener: noop,
      },
    });
    let initialScreenHtml = "";
    try {
      initialScreenHtml = renderToStaticMarkup(createElement(PairAgentScreen));
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
    }
    expect(initialScreenHtml).not.toContain("Proposed limits from your agent");
    expect(initialScreenHtml).not.toContain("10000000");
    expect(initialScreenHtml).not.toContain("ff-plan-path");
    expect(nonOriginReads(disconnectedSpy.spies.readContract)).toEqual([]);

    // Run PairAgentScreen's exact review state machine for the unverified vault link (disconnected)
    const disconnectedOutcome = await resolvePairScreenReview({
      extractedFragment: hash,
      config: hederaConfig,
      account: undefined,
      canSign: false,
      client: disconnectedSpy.client,
      nowSeconds: verified.pairing.issuedAt,
    });

    expect(disconnectedOutcome?.state).toMatchObject({ kind: "blocked", code: "unverified-vault" });
    expect(disconnectedSpy.spies.getLogs).toHaveBeenCalledWith(
      expect.objectContaining({ address: hederaConfig.factory }),
    );
    expect(nonOriginReads(disconnectedSpy.spies.readContract)).toEqual([]);
    expect(disconnectedSpy.spies.getBlock).not.toHaveBeenCalled();
    expect(disconnectedSpy.spies.getBalance).not.toHaveBeenCalled();
    expect(disconnectedSpy.spies.call).not.toHaveBeenCalled();

    const blockedHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: undefined,
        canSign: false,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: disconnectedOutcome!.state,
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    const blockedText = stripTags(blockedHtml);
    expect(blockedText).toContain("Frog Farm will not build this.");
    expect(blockedText).toContain("This vault address was not confirmed from the configured Frog Farm factory on this network.");
    // No plan data, no running-plan notice, and no interactive buttons or forms
    expect(blockedText).not.toContain("Proposed limits from your agent");
    expect(blockedText).not.toContain("10000000");
    expect(blockedText).not.toContain("30000000");
    expect(blockedText).not.toContain("2 trades per 6 hours");
    expect(blockedText).not.toContain(verified.fingerprint.display);
    expect(blockedText).not.toContain("running plan");
    expect(blockedHtml).not.toContain("ff-plan-path");
    expect(blockedHtml).not.toContain("ff-metric-tile");
    expect(blockedHtml).not.toContain("<button");
    expect(blockedHtml).not.toContain("<form");

    // 2. Connected owner opening the same unverified vault link: also blocked with zero vault contract reads
    const connectedSpy = makeSpyClient({
      factoryVerified: false,
      vault: verified.pairing.vault,
      owner,
      operator: verified.pairing.operator,
      nowSeconds: verified.pairing.issuedAt,
      nextGrantId: 999_999n,
      grantActive: true,
    });
    const connectedOutcome = await resolvePairScreenReview({
      extractedFragment: hash,
      config: hederaConfig,
      account: owner,
      canSign: true,
      client: connectedSpy.client,
      nowSeconds: verified.pairing.issuedAt,
    });
    expect(connectedOutcome?.state).toMatchObject({ kind: "blocked", code: "unverified-vault" });
    expect(nonOriginReads(connectedSpy.spies.readContract)).toEqual([]);
    expect(connectedSpy.spies.getBlock).not.toHaveBeenCalled();
    expect(connectedSpy.spies.getBalance).not.toHaveBeenCalled();
    expect(connectedSpy.spies.call).not.toHaveBeenCalled();

    // 3. Verified factory vault link (disconnected, active grant) resolves cleanly to preview with replace warning
    const verifiedSpy = makeSpyClient({
      factoryVerified: true,
      vault: verified.pairing.vault,
      owner,
      operator: verified.pairing.operator,
      nowSeconds: verified.pairing.issuedAt,
      nextGrantId: 2n,
      grantActive: true,
    });
    const verifiedOutcome = await resolvePairScreenReview({
      extractedFragment: hash,
      config: hederaConfig,
      account: undefined,
      canSign: false,
      client: verifiedSpy.client,
      nowSeconds: verified.pairing.issuedAt,
    });
    expect(verifiedOutcome?.state).toMatchObject({
      kind: "preview-only",
      reason: "connect-wallet",
      hasRunningPlan: true,
    });
    const previewHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: hederaConfig,
        account: undefined,
        canSign: false,
        fragmentInput: hash,
        onFragmentSubmit: noop,
        loading: false,
        review: verifiedOutcome!.state,
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    const previewText = stripTags(previewHtml);
    expect(previewText).toContain("This vault has a running plan. Pairing will replace it.");
    expect(previewText).toContain("Proposed limits from your agent");
    expect(previewText).toContain("10000000 raw");
    expect(previewText).toContain("30000000 raw");
    expect(previewText).toContain("2 trades per 6 hours");
    expect(previewText).toContain("Connect owner wallet");
  });

  it("uses a hardened factory's isVault as the origin check: a no blocks with zero vault reads, a yes proceeds", async () => {
    const hash = vectorHash("pairing-with-initial-grant");
    const verified = await verifyPairingBundle(decodeFragment(hash), byoVectors.chainId);
    const owner = "0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9" as Address;
    const base = {
      vault: verified.pairing.vault,
      owner,
      operator: verified.pairing.operator,
      nowSeconds: verified.pairing.issuedAt,
      nextGrantId: 2n,
      grantActive: true,
    };
    const review = (client: PublicClient) =>
      resolvePairScreenReview({
        extractedFragment: hash,
        config: hederaConfig,
        account: undefined,
        canSign: false,
        client,
        nowSeconds: verified.pairing.issuedAt,
      });

    // isVault false is definitive: blocked, even with a VaultCreated log present, and no vault read or log scan.
    const refused = makeSpyClient({ ...base, factoryVerified: true, factoryIsVault: false });
    expect((await review(refused.client))?.state).toMatchObject({ kind: "blocked", code: "unverified-vault" });
    expect(refused.spies.readContract).toHaveBeenCalledTimes(1);
    expect(refused.spies.readContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: hederaConfig.factory, functionName: "isVault", args: [verified.pairing.vault] }),
    );
    expect(nonOriginReads(refused.spies.readContract)).toEqual([]);
    expect(refused.spies.getLogs).not.toHaveBeenCalled();
    expect(refused.spies.getBlock).not.toHaveBeenCalled();
    expect(refused.spies.call).not.toHaveBeenCalled();

    // isVault true verifies the origin without logs; only then are vault reads made.
    const accepted = makeSpyClient({ ...base, factoryVerified: false, factoryIsVault: true });
    expect((await review(accepted.client))?.state).toMatchObject({ kind: "preview-only", hasRunningPlan: true });
    expect(accepted.spies.readContract.mock.calls[0][0]).toMatchObject({ address: hederaConfig.factory, functionName: "isVault" });
    expect(nonOriginReads(accepted.spies.readContract).length).toBeGreaterThan(0);
  });
});
