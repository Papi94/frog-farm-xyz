"use client";

import { useMemo } from "react";
import { verifyMoney, type MoneySummary } from "./verify";

/** Pass the summary fetched with ?verify=1. */
export function useMoneyVerification(summary?: MoneySummary | null) {
  return useMemo(() => verifyMoney(summary), [summary]);
}
