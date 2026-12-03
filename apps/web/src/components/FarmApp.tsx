"use client";

import { useState } from "react";
import type { Address } from "viem";
import { useAccount, useConnect, useDisconnect, useSwitchChain } from "wagmi";
import { Providers } from "@/app/providers";
import { chainConfigs, defaultChainConfig, getChainConfig, type ChainConfig } from "@/config/chains";
import { configWarnings } from "@/config/env";
import { shortAddress } from "@/lib/format";
import { CreateVault } from "./CreateVault";
import { FarmMap } from "./FarmMap";
import { VaultWorkspace } from "./VaultWorkspace";
import { Callout } from "./ui";

export function FarmApp() {
  return (
    <Providers>
      <Farm />
    </Providers>
  );
}

function Farm() {
  const { address, chainId, isConnected } = useAccount();
  const [preferredChainId, setPreferredChainId] = useState(defaultChainConfig.id);
  const [selected, setSelected] = useState<{ chainId: number; vault: Address } | null>(null);

  // Follow the wallet's network when it is supported; otherwise use the chain picked in the header.
  const config: ChainConfig = getChainConfig(chainId) ?? getChainConfig(preferredChainId) ?? defaultChainConfig;
  const selectedVault = selected && selected.chainId === config.id ? selected.vault : undefined;

  return (
    <main className="page">
      <header className="topbar">
        <div>
          <h1>Frog Farm</h1>
          <p className="muted">Vaults are fields. Farmhands work them only within the grants you sign.</p>
        </div>
        <WalletControls config={config} onPickChain={setPreferredChainId} />
      </header>

      {configWarnings.length > 0 && (
        <Callout tone="warn">
          <strong>Configuration</strong>
          <ul>
            {configWarnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </Callout>
      )}

      {!isConnected || !address ? (
        <Callout tone="info">Connect a browser wallet to see the vaults you own on {config.name}.</Callout>
      ) : (
        <>
          {chainId !== undefined && chainId !== config.id && (
            <Callout tone="warn">
              Your wallet is on an unsupported network. Showing {config.name}; switch networks before signing.
            </Callout>
          )}
          <div className="layout">
            <div className="column">
              <FarmMap
                config={config}
                owner={address}
                selected={selectedVault}
                onSelect={(vault) => setSelected({ chainId: config.id, vault })}
              />
              <CreateVault
                config={config}
                owner={address}
                onCreated={(vault) => setSelected({ chainId: config.id, vault })}
              />
            </div>
            <div className="column wide">
              {selectedVault ? (
                <VaultWorkspace key={`${config.id}:${selectedVault}`} config={config} vault={selectedVault} account={address} />
              ) : (
                <Callout tone="info">Select a field on the farm map to open its vault.</Callout>
              )}
            </div>
          </div>
        </>
      )}
    </main>
  );
}

function WalletControls({ config, onPickChain }: { config: ChainConfig; onPickChain: (id: number) => void }) {
  const { address, chainId, isConnected } = useAccount();
  const { connect, connectors, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChain, isPending: switching } = useSwitchChain();

  return (
    <div className="wallet">
      <label>
        Network{" "}
        <select
          value={config.id}
          onChange={(e) => {
            const id = Number(e.target.value);
            onPickChain(id);
            if (isConnected) switchChain({ chainId: id });
          }}
          disabled={switching}
        >
          {chainConfigs.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} ({c.id})
            </option>
          ))}
        </select>
      </label>
      {isConnected && address ? (
        <>
          <span className="mono" title={address}>
            {shortAddress(address)}
          </span>
          {chainId !== config.id && (
            <button type="button" onClick={() => switchChain({ chainId: config.id })} disabled={switching}>
              Switch wallet to {config.name}
            </button>
          )}
          <button type="button" className="secondary" onClick={() => disconnect()}>
            Disconnect
          </button>
        </>
      ) : (
        <>
          {connectors.map((connector) => (
            <button
              key={connector.uid}
              type="button"
              onClick={() => connect({ connector, chainId: config.id })}
              disabled={isPending}
            >
              Connect {connector.name}
            </button>
          ))}
          {error && <span className="error">{error.message}</span>}
        </>
      )}
    </div>
  );
}
