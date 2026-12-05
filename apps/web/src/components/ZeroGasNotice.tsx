"use client";

import Link from "next/link";
import type { Address } from "viem";
import { Icon } from "@/components/icons";
import { Notice } from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import { useNativeGasBalance } from "@/lib/hooks";
import { deployNeedsGas } from "@/lib/onboarding";
import { renderPlanCatalogLine } from "@/lib/reports/catalog";
import { isTestFundsAvailable } from "@/lib/walletFunds";

/** How often a zero native balance is re-read, so the create button re-enables soon after test gas arrives. */
export const ZERO_GAS_RECHECK_MS = 15_000;

/**
 * True while the connected wallet's native balance is known to be zero on a network where vaults can be created.
 * Every create-vault path uses this, so none of them opens a wallet prompt that can only fail.
 */
export function useCreateVaultNeedsGas(config: ChainConfig, account: Address | undefined): boolean {
  const gas = useNativeGasBalance(config, account, { enabled: Boolean(config.factory), pollWhileZero: ZERO_GAS_RECHECK_MS });
  return deployNeedsGas({ account, factoryDeployed: Boolean(config.factory), nativeBalance: gas.data });
}

/**
 * "You need HBAR for the network fee before you can create a vault." with Get test funds as the gold action, since
 * the create button is disabled and secondary until gas arrives.
 */
export function ZeroGasNotice({ config, onNavigate }: { config: ChainConfig; onNavigate?: () => void }) {
  return (
    <Notice kind="warning">
      <span data-deploy-no-gas>
        {renderPlanCatalogLine("plan-onboard-no-gas", [{ key: "gas", kind: "symbol", value: config.chain.nativeCurrency.symbol }])}
      </span>
      {isTestFundsAvailable(config) && (
        <div className="actions" style={{ marginTop: 8 }}>
          <Link className="game-btn game-btn-gold game-btn-sm" href="/faucet/" onClick={onNavigate}>
            <Icon name="sprout" /> {renderPlanCatalogLine("plan-onboard-get-test-funds")}
          </Link>
        </div>
      )}
    </Notice>
  );
}
