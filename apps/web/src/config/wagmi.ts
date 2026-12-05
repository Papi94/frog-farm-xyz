import { base, baseSepolia, hedera, hederaTestnet } from "viem/chains";
import { createConfig, http } from "wagmi";
import { injected } from "wagmi/connectors";
import { baseConfig, baseSepoliaConfig, hederaConfig, hederaTestnetConfig } from "./chains";

/**
 * Injected wallets only (browser extensions and EIP-6963 providers); no WalletConnect project id is needed.
 * Reads use the configured public RPCs with a 15s timeout because chunked log scans can be slow.
 */
export const wagmiConfig = createConfig({
  chains: [baseSepoliaConfig.chain, hederaTestnetConfig.chain, baseConfig.chain, hederaConfig.chain],
  connectors: [injected()],
  pollingInterval: 12_000,
  transports: {
    [baseSepolia.id]: http(baseSepoliaConfig.rpcUrl, { timeout: 15_000 }),
    [hederaTestnet.id]: http(hederaTestnetConfig.rpcUrl, { timeout: 15_000 }),
    [base.id]: http(baseConfig.rpcUrl, { timeout: 15_000 }),
    [hedera.id]: http(hederaConfig.rpcUrl, { timeout: 15_000 }),
  },
});

export type SupportedChainId = typeof baseSepolia.id | typeof hederaTestnet.id | typeof base.id | typeof hedera.id;

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}
