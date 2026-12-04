"use client";

import { useRef } from "react";
import { useConfig } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";
import { sameToken } from "@/config/hireRegistry";
import { hireReadClient } from "@/farmhands/settings/chainFacts";
import type { HireScope } from "@/farmhands/settings/prepare";
import { useTx } from "../hooks";
import { wasSubmitted } from "../tx";
import { signMoneyRenewal, simulateMoneyAction, type MoneyRenewal } from "./builders";

/** Shared review and wallet path for Extend and Set a new end date. Keep the original builder result. */
export function useMoneyRenewal({ config, vault, account, ownerActions }: HireScope) {
  const wagmi = useConfig();
  const tx = useTx();
  const revision = useRef(0);
  const prepared = useRef<MoneyRenewal | undefined>(undefined);

  const clearReview = () => {
    revision.current++;
    prepared.current = undefined;
  };

  const checkScope = (review: MoneyRenewal) => {
    if (!ownerActions || !account || !sameToken(account, review.owner) || !sameToken(vault, review.vault)) {
      throw new Error("Connect the owner of the reviewed vault.");
    }
  };

  const prepare = async (review: MoneyRenewal) => {
    clearReview();
    checkScope(review);
    const id = revision.current;
    const { data } = review;
    await simulateMoneyAction(hireReadClient(config), review);
    if (revision.current === id && review.data === data) prepared.current = review;
  };

  const sign = async (review: MoneyRenewal) => {
    checkScope(review);
    if (prepared.current !== review) throw new Error("Review and simulate the renewal before signing.");
    const id = revision.current;
    const outcome = await tx.run(config.id, () => signMoneyRenewal(hireReadClient(config), review, (request) => {
      const connection = getConnection(wagmi);
      if (revision.current !== id || prepared.current !== review || request.chainId !== config.id ||
          connection.chainId !== request.chainId || !connection.address || !sameToken(connection.address, request.account)) {
        throw new Error("The wallet or reviewed renewal changed.");
      }
      return sendTransaction(wagmi, { chainId: request.chainId, account: request.account, to: request.to, data: request.data });
    }));
    if (wasSubmitted(outcome) && revision.current === id) clearReview();
    return outcome;
  };

  return { prepare, sign, clearReview, tx };
}
