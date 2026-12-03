"use client";

import { useState } from "react";
import { getAddress, isAddress, parseEventLogs, type Address } from "viem";
import { useConfig } from "wagmi";
import { writeContract } from "wagmi/actions";
import { frogVaultFactoryAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import { useTx, useWatchedVaults } from "@/lib/hooks";
import { AddressText, Callout, Section, TxStatus } from "./ui";

export function CreateVault({
  config,
  owner,
  onCreated,
}: {
  config: ChainConfig;
  owner: Address;
  onCreated: (vault: Address) => void;
}) {
  const wagmiConfig = useConfig();
  const tx = useTx();
  const watched = useWatchedVaults(config.id, owner);
  const [manual, setManual] = useState("");

  const create = async () => {
    if (!config.factory) return;
    const factory = config.factory;
    const outcome = await tx.run(config.id, () =>
      writeContract(wagmiConfig, {
        chainId: config.id,
        address: factory,
        abi: frogVaultFactoryAbi,
        functionName: "createVault",
        args: [owner],
      }),
    );
    if (outcome.kind !== "confirmed") return;
    const [created] = parseEventLogs({
      abi: frogVaultFactoryAbi,
      eventName: "VaultCreated",
      logs: outcome.receipt.logs,
    }).filter(
      (l) => l.address.toLowerCase() === factory.toLowerCase(),
    );
    if (created) {
      watched.add(created.args.vault);
      onCreated(created.args.vault);
    }
  };

  return (
    <Section title="New field">
      {config.factory ? (
        <>
          <p>
            Deploy a vault you own through the factory <AddressText config={config} address={config.factory} />. The
            factory calls <code>createVault({owner})</code> and keeps no control over the vault.
          </p>
          <button type="button" onClick={create} disabled={tx.busy}>
            Create vault on {config.name}
          </button>
          <TxStatus config={config} state={tx.state} />
        </>
      ) : (
        <Callout tone="warn">
          No factory is configured for {config.name}. Set the factory address variable for this chain (see
          .env.example).
        </Callout>
      )}
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (isAddress(manual.trim(), { strict: false })) {
            const vault = getAddress(manual.trim());
            watched.add(vault);
            onCreated(vault);
            setManual("");
          }
        }}
      >
        <input
          aria-label="Vault address"
          placeholder="Add an existing vault by address (0x…)"
          value={manual}
          onChange={(e) => setManual(e.target.value)}
        />
        <button type="submit" className="secondary" disabled={!isAddress(manual.trim(), { strict: false })}>
          Add
        </button>
      </form>
    </Section>
  );
}
