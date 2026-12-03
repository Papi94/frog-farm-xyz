import { getAddress, numberToHex, type Address } from "viem";
import { base, hederaTestnet } from "viem/chains";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, disconnect, getConnection, switchChain } from "wagmi/actions";
import { wagmiConfig } from "./wagmi";

const ACCOUNT: Address = "0x1111111111111111111111111111111111111111";

type Listener = (payload: unknown) => void;

/** Minimal EIP-1193 wallet like a browser extension: one account, chain switching, permission revoke. */
function injectedWallet(initialChainId: number) {
  let chainId = initialChainId;
  let connected = false;
  const methods: string[] = [];
  const listeners = new Map<string, Set<Listener>>();
  const emit = (event: string, payload: unknown) => listeners.get(event)?.forEach((fn) => fn(payload));

  const provider = {
    async request({ method, params }: { method: string; params?: unknown[] }) {
      methods.push(method);
      switch (method) {
        case "wallet_requestPermissions":
          connected = true;
          return [{ parentCapability: "eth_accounts", caveats: [{ type: "restrictReturnedAccounts", value: [ACCOUNT] }] }];
        case "eth_requestAccounts":
          connected = true;
          return [ACCOUNT];
        case "eth_accounts":
          return connected ? [ACCOUNT] : [];
        case "eth_chainId":
          return numberToHex(chainId);
        case "wallet_switchEthereumChain": {
          chainId = Number((params?.[0] as { chainId: string }).chainId);
          emit("chainChanged", numberToHex(chainId));
          return null;
        }
        case "wallet_revokePermissions":
          connected = false;
          return null;
        default:
          throw Object.assign(new Error(`unsupported ${method}`), { code: 4200 });
      }
    },
    on(event: string, fn: Listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    removeListener(event: string, fn: Listener) {
      listeners.get(event)?.delete(fn);
    },
  };
  return { provider, methods, chainId: () => chainId };
}

describe("wagmi config with an injected wallet", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("connects, switches to Hedera testnet and back, and disconnects", async () => {
    const wallet = injectedWallet(base.id);
    vi.stubGlobal("window", { ethereum: wallet.provider });
    const [injected] = wagmiConfig.connectors;
    expect(injected.type).toBe("injected");

    const result = await connect(wagmiConfig, { connector: injected });
    expect(result.accounts).toEqual([getAddress(ACCOUNT)]);
    expect(result.chainId).toBe(base.id);
    expect(getConnection(wagmiConfig)).toMatchObject({ status: "connected", address: ACCOUNT, chainId: base.id });

    expect(hederaTestnet.id).toBe(296);
    await switchChain(wagmiConfig, { chainId: hederaTestnet.id });
    expect(wallet.chainId()).toBe(296);
    expect(getConnection(wagmiConfig).chainId).toBe(296);

    await switchChain(wagmiConfig, { chainId: base.id });
    expect(wallet.chainId()).toBe(base.id);
    expect(getConnection(wagmiConfig).chainId).toBe(base.id);

    await disconnect(wagmiConfig);
    expect(getConnection(wagmiConfig)).toMatchObject({ status: "disconnected", address: undefined });
    expect(wallet.methods).toContain("wallet_revokePermissions");
  });
});
