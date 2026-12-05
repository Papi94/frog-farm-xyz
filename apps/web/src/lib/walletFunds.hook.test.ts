import { QueryClient, type UseQueryOptions } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Address } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { baseSepoliaConfig, hederaTestnetConfig, type ChainConfig } from "@/config/chains";

// Integration test through the real useWalletTokenBalances, useNativeGasBalance, and useTestnetWalletFunds hooks with
// a mocked public client per chain. useQuery is driven by a real QueryClient: each "render" records the options the
// hooks pass, "mount" runs the enabled queries exactly as react-query would, and the next render reads the cache.

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const ACCOUNT = "0x111111111111111111111111111111111111aBcD" as Address;

type BalanceSheet = { native: bigint; tokens: Record<string, bigint> };

const harness = vi.hoisted(() => ({
  queryClient: undefined as unknown as QueryClient,
  observed: [] as UseQueryOptions[],
  publicClientChains: [] as (number | undefined)[],
  sheets: {} as Record<number, BalanceSheet>,
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useMemo: <T,>(factory: () => T) => factory(),
  useCallback: <T,>(fn: T) => fn,
}));

vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQuery: (opts: UseQueryOptions) => {
    harness.observed.push(opts);
    const qc = harness.queryClient;
    const enabled = opts.enabled !== false;
    return {
      data: enabled ? qc.getQueryData(opts.queryKey) : undefined,
      isFetching: false,
      isLoading: false,
      refetch: () => (enabled ? qc.fetchQuery({ ...opts, staleTime: 0 } as never) : Promise.resolve(undefined)),
    };
  },
}));

vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  usePublicClient: ({ chainId }: { chainId?: number } = {}) => {
    harness.publicClientChains.push(chainId);
    if (chainId === undefined || !harness.sheets[chainId]) return undefined;
    return {
      getBalance: async ({ address }: { address: Address }) => {
        expect(address.toLowerCase()).toBe(ACCOUNT.toLowerCase());
        return harness.sheets[chainId].native;
      },
      // Like an RPC node, the mocked token contract ignores address casing.
      readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args: [Address] }) => {
        expect(functionName).toBe("balanceOf");
        expect(args[0].toLowerCase()).toBe(ACCOUNT.toLowerCase());
        const hit = Object.entries(harness.sheets[chainId].tokens).find(([k]) => k.toLowerCase() === address.toLowerCase());
        if (!hit) throw new Error("execution reverted");
        return hit[1];
      },
    };
  },
}));

const { useNativeGasBalance, useWalletTokenBalances } = await import("@/lib/hooks");
const { useTestnetWalletFunds } = await import("@/lib/walletFunds");

const baseSepolia: ChainConfig = baseSepoliaConfig;
const [sepoliaUsdc, sepoliaWbtc] = baseSepolia.tokens;

/** Runs every enabled query the last render observed, like react-query does on mount, then clears the log. */
async function mount() {
  const pending = harness.observed
    .filter((opts) => opts.enabled !== false)
    .map((opts) => harness.queryClient.fetchQuery(opts as never));
  harness.observed = [];
  await Promise.all(pending);
}

beforeEach(() => {
  harness.queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  harness.observed = [];
  harness.publicClientChains = [];
  harness.sheets = {
    [baseSepolia.id]: { native: 0n, tokens: { [sepoliaUsdc.address]: 0n, [sepoliaWbtc.address]: 0n } },
    // The wallet's current chain is funded; the selected testnet must never read it.
    [hederaTestnetConfig.id]: {
      native: 50n * 10n ** 18n,
      tokens: Object.fromEntries(hederaTestnetConfig.tokens.map((t) => [t.address, 10n ** 12n])),
    },
  };
});

describe("useWalletTokenBalances and useTestnetWalletFunds through a mocked public client", () => {
  it("config tokens are checksummed, and the hook returns lowercase keys for checksummed, lowercase, or mixed input", async () => {
    expect(sepoliaUsdc.address).not.toBe(sepoliaUsdc.address.toLowerCase());
    harness.sheets[baseSepolia.id].tokens[sepoliaUsdc.address] = 7_000_000n;

    const expected = {
      [sepoliaUsdc.address.toLowerCase()]: 7_000_000n,
      [sepoliaWbtc.address.toLowerCase()]: 0n,
    };
    const checksummed = [sepoliaUsdc.address, sepoliaWbtc.address];
    useWalletTokenBalances(baseSepolia, ACCOUNT, checksummed);
    await mount();
    expect(useWalletTokenBalances(baseSepolia, ACCOUNT, checksummed).data).toEqual(expected);

    harness.queryClient.clear();
    const mixed = [
      sepoliaUsdc.address.toLowerCase() as Address,
      sepoliaWbtc.address.toUpperCase().replace("0X", "0x") as Address,
    ];
    useWalletTokenBalances(baseSepolia, ACCOUNT, mixed);
    await mount();
    expect(useWalletTokenBalances(baseSepolia, ACCOUNT, mixed).data).toEqual(expected);
    expect(new Set(harness.publicClientChains)).toEqual(new Set([baseSepolia.id]));
  });

  it("reads config.id, the selected testnet, not the funded chain the wallet is on, and opens for an empty wallet", async () => {
    useTestnetWalletFunds(baseSepolia, ACCOUNT);
    const keys = harness.observed.map((o) => o.queryKey);
    expect(keys).toContainEqual(["walletNativeBalance", baseSepolia.id, ACCOUNT.toLowerCase()]);
    expect(keys).toContainEqual([
      "walletTokenBalances",
      baseSepolia.id,
      ACCOUNT.toLowerCase(),
      [sepoliaUsdc.address, sepoliaWbtc.address].map((a) => a.toLowerCase()).sort().join(","),
    ]);
    await mount();

    const funds = useTestnetWalletFunds(baseSepolia, ACCOUNT);
    expect(harness.publicClientChains.length).toBeGreaterThan(0);
    expect(harness.publicClientChains.every((id) => id === baseSepolia.id)).toBe(true);
    expect(funds.nativeBalance).toBe(0n);
    expect(funds.evaluation).toMatchObject({ loaded: true, needsFunds: true, hasGas: false, reason: "no-gas-or-tokens" });

    // The faucet card's own zero-gas guard reads the same cache entry, so both agree without a second RPC call.
    expect(useNativeGasBalance(baseSepolia, ACCOUNT).data).toBe(0n);
  });

  it("treats a funded wallet as funded, and a failed token read as loading rather than empty", async () => {
    harness.sheets[baseSepolia.id] = { native: 10n ** 15n, tokens: { [sepoliaUsdc.address]: 1_000_000n } };
    useTestnetWalletFunds(baseSepolia, ACCOUNT);
    await mount();
    expect(useTestnetWalletFunds(baseSepolia, ACCOUNT).evaluation).toMatchObject({ reason: "funded", needsFunds: false });

    // tWBTC reverts and tUSDC is zero: not enough evidence that the wallet is empty, so the modal must not open yet.
    harness.queryClient.clear();
    harness.sheets[baseSepolia.id] = { native: 10n ** 15n, tokens: { [sepoliaUsdc.address]: 0n } };
    useTestnetWalletFunds(baseSepolia, ACCOUNT);
    await mount();
    expect(useTestnetWalletFunds(baseSepolia, ACCOUNT).evaluation).toMatchObject({ loaded: false, reason: "loading" });
  });

  it("refetch after a drip lands moves the evaluation from empty to funded", async () => {
    useTestnetWalletFunds(baseSepolia, ACCOUNT);
    await mount();
    expect(useTestnetWalletFunds(baseSepolia, ACCOUNT).evaluation.reason).toBe("no-gas-or-tokens");

    harness.sheets[baseSepolia.id] = {
      native: 5n * 10n ** 15n,
      tokens: { [sepoliaUsdc.address]: 1_000_000_000n, [sepoliaWbtc.address]: 1_000_000n },
    };
    // Cached for 30s, so without the refetch the stale empty reading would stay.
    harness.observed = [];
    expect(useTestnetWalletFunds(baseSepolia, ACCOUNT).evaluation.reason).toBe("no-gas-or-tokens");
    await useTestnetWalletFunds(baseSepolia, ACCOUNT).refetch();

    const after = useTestnetWalletFunds(baseSepolia, ACCOUNT);
    expect(after.evaluation).toMatchObject({ reason: "funded", needsFunds: false, hasGas: true, hasTokens: true });
    expect(after.nativeBalance).toBe(5n * 10n ** 15n);
  });

  it("AppShell feeds the selected config and refetches on claim; the drip invalidates every query when it settles", () => {
    const appShell = readFileSync(path.join(REPO_ROOT, "apps/web/src/components/AppShell.tsx"), "utf8");
    expect(appShell).toContain("const { config, walletChainId, account, pickChain, selectedVault } = useFarm();");
    expect(appShell).toContain("useTestnetWalletFunds(config, account)");
    expect(appShell).toMatch(/const handleTestFundsClaimed = useCallback\(\(\) => \{[\s\S]*?void refetchWalletFunds\(\);/);
    expect(appShell).toContain("onClaimed={handleTestFundsClaimed}");

    const farmContext = readFileSync(path.join(REPO_ROOT, "apps/web/src/components/FarmContext.tsx"), "utf8");
    expect(farmContext).toContain("const config = getChainConfig(Number(storedChain)) ?? defaultChainConfig;");

    const faucetCard = readFileSync(path.join(REPO_ROOT, "apps/web/src/components/FaucetCard.tsx"), "utf8");
    expect(faucetCard).toMatch(/void queryClient\.invalidateQueries\(\);\s*onClaimed\?\.\(\);/);
  });

  it("stays idle on mainnets and while disconnected", () => {
    useTestnetWalletFunds(baseSepolia, undefined);
    expect(harness.observed.every((o) => o.enabled === false)).toBe(true);
    harness.observed = [];
    const mainnet = { ...baseSepolia, testnet: false } as ChainConfig;
    const funds = useTestnetWalletFunds(mainnet, ACCOUNT);
    expect(harness.observed.every((o) => o.enabled === false)).toBe(true);
    expect(funds.evaluation.reason).toBe("not-testnet");
  });
});
