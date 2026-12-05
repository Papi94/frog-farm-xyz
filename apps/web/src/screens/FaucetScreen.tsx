"use client";

import Link from "next/link";
import { useConnection, useSwitchChain } from "wagmi";
import { useFarm } from "@/components/FarmContext";
import { FaucetCard } from "@/components/FaucetCard";
import { Icon } from "@/components/icons";
import { ChainLabel, Notice, PageHeading } from "@/components/ui";
import { chainConfigs } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { dripConfig } from "@/lib/drip";
import { faucetAddress } from "@/lib/faucet";

/**
 * Dedicated /faucet screen reachable before connecting a wallet.
 * On chains with a drip API, lets testers type or paste any 0x address and press "Send test funds"
 * without connecting or signing. On chains with only a contract faucet, shows the secondary self-claim fallback.
 */
export function FaucetScreen() {
  const { config, pickChain } = useFarm();
  const { isConnected } = useConnection();
  const { mutate: switchChain } = useSwitchChain();

  const activeDrip = dripConfig(config);
  const activeFaucet = faucetAddress(config);
  const fundedTestnets = chainConfigs.filter((c) => Boolean(dripConfig(c) || faucetAddress(c)));

  const description = activeDrip
    ? `Paste any ${config.name} wallet address to get test gas and demo tokens. No wallet connection or signature needed.`
    : activeFaucet
      ? `Claim demo tokens on ${config.name} directly from the testnet faucet contract.`
      : `Test funds are available only on supported Frog Farm testnets, never on mainnets.`;

  return (
    <div className="stack">
      <PageHeading eyebrow="Testnet" title="Test funds" description={description} />

      {activeDrip || activeFaucet ? (
        <>
          <FaucetCard variant="card" />

          <section className="vault-ledger ledger-form" aria-label="Next steps">
            <header className="vault-ledger-rail">
              <h2>
                <Icon name="sprout" /> Next steps
              </h2>
              <ChainLabel name={config.name} testnet={config.testnet} />
            </header>
            <div className="ledger-form-body stack">
              <p className="small muted">
                Once your wallet has test funds on {config.name}, connect your wallet to create a vault, deposit demo tokens, and test Farmhand permissions.
              </p>
              <div className="actions">
                <Link href="/deploy" className="game-btn game-btn-gold game-btn-sm">
                  <Icon name="sprout" /> Create a vault
                </Link>
                <Link href="/" className="game-btn game-btn-wood game-btn-sm">
                  Go to Home
                </Link>
              </div>
            </div>
          </section>
        </>
      ) : (
        <Notice kind="info">
          <div className="stack">
            <p>
              <strong>No test funds faucet is active on {config.name}.</strong> Test funds are offered only on configured testnets.
            </p>
            {fundedTestnets.length > 0 && (
              <div className="game-inline-switches">
                {fundedTestnets.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className="game-btn game-btn-gold game-btn-sm"
                    onClick={() => {
                      pickChain(c.id);
                      if (isConnected && c.factory) switchChain({ chainId: c.id as SupportedChainId });
                    }}
                  >
                    <Icon name="sprout" /> Use {c.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        </Notice>
      )}
    </div>
  );
}
