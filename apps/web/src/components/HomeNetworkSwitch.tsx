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
            checked={selected.id === chain.id}
            onChange={() => setStoredChain(String(chain.id))}
          />
          <span>{chain.testnet ? "Testnet" : "Mainnet"} <small>{chain.testnet ? "Hedera" : chain.name}</small></span>
        </label>
      ))}
    </fieldset>
  );
}
