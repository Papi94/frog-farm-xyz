"use client";

import { useRef, useState } from "react";
import { useConfig } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";
import { sameToken } from "@/config/hireRegistry";
import { hireReadClient } from "@/farmhands/settings/chainFacts";
import type { HireScope } from "@/farmhands/settings/prepare";
import { useTx } from "../hooks";
import { wasSubmitted } from "../tx";
import { signMoneyRenewal } from "./builders";
import {
  blockedRenewalReview, prepareMoneyRenewalReview, requireReviewedRenewal, type MoneyRenewalIntent, type MoneyRenewalReview,
} from "./renewalReview";

/** Review model for Extend and Set a new end date. Render priceChecks and gate Sign on canSign. */
export function useMoneyRenewal({ config, vault, account, ownerActions }: HireScope) {
  const wagmi = useConfig();
  const tx = useTx();
  const scope = { chainId: config.id, vault, account, ownerActions };
  const revision = useRef(0);
  const prepared = useRef<MoneyRenewalReview | undefined>(undefined);
  const [review, setReview] = useState<MoneyRenewalReview>();

  const clearReview = () => {
    revision.current++;
    prepared.current = undefined;
    setReview(undefined);
  };

  const prepare = async (intent: MoneyRenewalIntent) => {
    clearReview();
    const id = revision.current;
    const result = await prepareMoneyRenewalReview(hireReadClient(config), scope, intent);
    if (revision.current !== id) return;
    prepared.current = result;
    setReview(result);
    return result;
  };

  const sign = async () => {
    const renewal = requireReviewedRenewal(scope, prepared.current);
    const id = revision.current;
    const outcome = await tx.run(config.id, async () => {
      let walletRequested = false;
      try {
        return await signMoneyRenewal(hireReadClient(config), renewal, (request) => {
          const connection = getConnection(wagmi);
          if (revision.current !== id || requireReviewedRenewal(scope, prepared.current) !== renewal ||
              request.chainId !== config.id || connection.chainId !== request.chainId || !connection.address ||
              !sameToken(connection.address, request.account)) {
            throw new Error("The wallet or reviewed renewal changed.");
          }
          walletRequested = true;
          return sendTransaction(wagmi, { chainId: request.chainId, account: request.account, to: request.to, data: request.data });
        });
      } catch (error) {
        if (!walletRequested && revision.current === id) {
          const blocked = blockedRenewalReview(error);
          prepared.current = blocked;
          setReview(blocked);
        }
        throw error;
      }
    });
    if (wasSubmitted(outcome) && revision.current === id) clearReview();
    return outcome;
  };

  const canSign = Boolean(review?.canSign && ownerActions && account && !tx.busy &&
    review.renewal.settings.chainId === config.id && sameToken(review.renewal.vault, vault) && sameToken(review.renewal.owner, account));
  return { prepare, sign, clearReview, review, canSign, tx };
}
