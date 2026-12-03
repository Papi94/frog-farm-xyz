import { createConfig, http } from "wagmi";
import { injected } from "wagmi/connectors";
import { baseConfig, hederaTestnetConfig } from "./chains";

/**
 * Injected wallets only (browser extensions and EIP-6963 providers); no WalletConnect project id is needed.
 * Reads use the configured public RPCs with a 30s timeout because chunked log scans can be slow.
 */
export const wagmiConfig = createConfig({
  chains: [baseConfig.chain, hederaTestnetConfig.chain],
  connectors: [injected()],
  transports: {
    [baseConfig.id]: http(baseConfig.rpcUrl, { timeout: 30_000 }),
    [hederaTestnetConfig.id]: http(hederaTestnetConfig.rpcUrl, { timeout: 30_000 }),
  },
});

export type SupportedChainId = (typeof wagmiConfig)["chains"][number]["id"];

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}
