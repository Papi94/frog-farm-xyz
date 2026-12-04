"use client";

import { useCallback } from "react";
import { useConfig, usePublicClient } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";
import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import { buildDeposit, readDepositToken, simulateDeposit, type DepositPreview } from "./deposit";

type DepositSelection = { kind: "native" } | { kind: "erc20"; address: string };

export function useDeposit(config: ChainConfig, vault: Address, account: Address | undefined, ownerActions: boolean) {
  const client = usePublicClient({ chainId: config.id });
  const wagmi = useConfig();

  const prepare = useCallback(async (selection: DepositSelection, amount: string) => {
    if (!client || !account || !ownerActions) throw new Error("Connect the vault owner on the selected network.");
    const configuredTokens = config.tokens.map((t) => t.address);
    const asset = selection.kind === "native"
      ? { kind: "native" as const, symbol: config.chain.nativeCurrency.symbol, decimals: config.chain.nativeCurrency.decimals }
      : await readDepositToken(client, vault, selection.address, configuredTokens);
    return buildDeposit({ chainId: config.id, vault, account, asset, amount });
  }, [account, client, config, ownerActions, vault]);

  const simulate = useCallback((preview: DepositPreview) => {
    if (!client || !ownerActions || preview.chainId !== config.id ||
        preview.vault.toLowerCase() !== vault.toLowerCase() || preview.account.toLowerCase() !== account?.toLowerCase()) {
      throw new Error("The deposit review no longer matches this wallet and vault.");
    }
    return simulateDeposit(client, preview, config.tokens.map((t) => t.address));
  }, [account, client, config, ownerActions, vault]);

  const send = useCallback(async (preview: DepositPreview) => {
    await simulate(preview);
    const connection = getConnection(wagmi);
    if (connection.chainId !== preview.chainId || connection.address?.toLowerCase() !== preview.account.toLowerCase()) {
      throw new Error("The connected wallet or network changed. Review the deposit again.");
    }
    return sendTransaction(wagmi, {
      chainId: preview.chainId, account: preview.account,
      to: preview.to, data: preview.data, value: preview.value || undefined,
    });
  }, [simulate, wagmi]);

  return { prepare, simulate, send };
}
