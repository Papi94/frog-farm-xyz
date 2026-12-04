"use client";

import { CHAIN_PREFERENCE_KEY, chainConfigs, defaultChainConfig } from "@/config/chains";
import { useLocalStorage } from "@/lib/hooks";

export function HomeNetworkSwitch() {
  const [storedChain, setStoredChain] = useLocalStorage(CHAIN_PREFERENCE_KEY);
  const selected = chainConfigs.find((chain) => String(chain.id) === storedChain) ?? defaultChainConfig;

  return (
    <fieldset className="home-network">
      <legend className="sr-only">Preferred network</legend>
      {chainConfigs.map((chain) => (
        <label key={chain.id}>
          <input
            className="sr-only"
            type="radio"
            name="home-network"
            aria-label={chain.name}
            checked={selected.id === chain.id}
            onChange={() => setStoredChain(String(chain.id))}
          />
          <span>{chain.id === 8453 || chain.id === 84532 ? "Base" : "Hedera"}
            {chain.testnet && <small>{chain.id === 84532 ? "Sepolia" : "test"}</small>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}
