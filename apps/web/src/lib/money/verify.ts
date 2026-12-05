import type { Hex } from "viem";
import type { PlanAsset, PlanBook, PlanGrant, SummaryMoney, SummaryTokenBalance, VaultSummaryV1 } from "@/components/money/types";
import { chainlinkPriceE8, computePosition, evaluatePosition, fillFingerprint, type BasisFill, type BasisPrices } from "@/farmhands/costbasis/costbasis";
import { add, address, cashflows, decimal, hash, invalid, list, MAX_ROUNDS, MAX_TOKENS, natural, readFacts, record, timestamp, type Fact } from "./facts";

type BookGrant = Pick<PlanGrant, "grantId" | "tokenIn" | "tokenOut">;
export type MoneySummary = Pick<VaultSummaryV1, "vault" | "asOf" | "money"> & {
  plan: { planId: string; assets: readonly PlanAsset[]; grants: readonly BookGrant[] } | null;
  verification?: unknown;
};
type Status = "match" | "mismatch" | "unavailable";
type Value = string | number | boolean | null;
export type MoneyVerificationField = { field: string; status: Status; expected?: Value; reported?: Value };
export const MONEY_MATCH_BADGE = "Matches the indexer's inputs";
export type MoneyVerification =
  | { status: "match"; fields: readonly MoneyVerificationField[]; badgeLabel: typeof MONEY_MATCH_BADGE }
  | { status: Exclude<Status, "match">; fields: readonly MoneyVerificationField[]; badgeLabel?: never };
export type MoneyVerificationProps = { verification: MoneyVerification };

type Token = { address: Hex; decimals: number; symbol: string; feed: Hex | null; maxStaleness: bigint };
type Round = { id: bigint; answer: bigint; decimals: number; updatedAt: bigint };
type Price = { status: "missing" } | { status: "fresh" | "stale"; round: Round; e8: bigint };
type Flow = ReturnType<typeof cashflows>[number];

const usd = (raw: bigint, e8: bigint, decimals: number) => raw * e8 / (10n ** BigInt(decimals + 2));
const min = (a: bigint, b: bigint) => a < b ? a : b;
const maxInt64 = (1n << 63n) - 1n;
const ordered = (a: bigint, b: bigint) => a < b ? -1 : a > b ? 1 : 0;

function priceBook(raw: unknown) {
  const feeds = new Map<Hex, Map<bigint, Round>>();
  for (const value of list(raw, MAX_ROUNDS)) {
    const row = record(value);
    const feed = address(row.feed);
    const round = { id: decimal(row.roundId), answer: decimal(row.answer, true),
      decimals: natural(row.decimals, 36), updatedAt: timestamp(row.updatedAt) };
    const rounds = feeds.get(feed) ?? new Map<bigint, Round>();
    const prior = rounds.get(round.id);
    if (prior && (prior.answer !== round.answer || prior.decimals !== round.decimals || prior.updatedAt !== round.updatedAt)) invalid();
    rounds.set(round.id, round);
    feeds.set(feed, rounds);
  }
  const sorted = new Map([...feeds].map(([feed, rounds]) => [feed, [...rounds.values()]
    .filter((round) => round.answer > 0n)
    .sort((a, b) => ordered(a.updatedAt, b.updatedAt) || ordered(a.id, b.id))]));
  return (token: Token, at: bigint): Price => {
    const rounds = token.feed && sorted.get(token.feed);
    if (!rounds) return { status: "missing" };
    let start = 0, end = rounds.length;
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      if (rounds[middle].updatedAt <= at) start = middle + 1;
      else end = middle;
    }
    const round = rounds[start - 1];
    if (!round) return { status: "missing" };
    return { status: at - round.updatedAt <= token.maxStaleness ? "fresh" : "stale", round,
      e8: chainlinkPriceE8(round.answer, round.decimals) };
  };
}
type PriceBook = ReturnType<typeof priceBook>;

function holding(flows: readonly Flow[], tokens: ReadonlyMap<Hex, Token>, price: PriceBook, now: bigint) {
  const shadow = new Map<Hex, bigint>();
  let surplus = 0n;
  function valueAt(at: bigint) {
    let value = 0n;
    for (const [token, amount] of shadow) {
      if (amount === 0n) continue;
      const meta = tokens.get(token)!;
      const mark = price(meta, at);
      if (mark.status !== "fresh") return;
      value += usd(amount, mark.e8, meta.decimals);
    }
    return value;
  }
  for (const flow of flows) {
    if (flow.kind === "deposit") {
      add(shadow, flow.token, flow.amount);
      continue;
    }
    const direct = min(flow.amount, shadow.get(flow.token) ?? 0n);
    add(shadow, flow.token, -direct);
    const remaining = flow.amount - direct;
    if (remaining === 0n) continue;
    const meta = tokens.get(flow.token)!;
    const mark = price(meta, flow.time);
    const value = valueAt(flow.time);
    if (mark.status !== "fresh" || value === undefined) return;
    const withdrawn = usd(remaining, mark.e8, meta.decimals);
    if (value === 0n || withdrawn >= value) {
      surplus += withdrawn - value;
      shadow.clear();
    } else {
      for (const [token, raw] of shadow) shadow.set(token, raw * (value - withdrawn) / value);
    }
  }
  const value = valueAt(now);
  return value === undefined ? undefined : value - surplus;
}

function recompute(summary: MoneySummary) {
  const evidence = record(summary.verification);
  const input = record(evidence.input);
  const vault = address(input.vault);
  const now = timestamp(input.now);
  if (vault !== address(summary.vault) || now !== timestamp(summary.asOf.time)) invalid();
  const tokens = new Map<Hex, Token>();
  for (const value of list(input.tokens, MAX_TOKENS)) {
    const row = record(value);
    const token = address(row.address);
    if (tokens.has(token) || typeof row.symbol !== "string" || !/^[A-Za-z0-9.]{1,16}(?![\s\S])/.test(row.symbol)) invalid();
    tokens.set(token, { address: token, symbol: row.symbol, decimals: natural(row.decimals, 36),
      feed: row.feed === null ? null : address(row.feed), maxStaleness: BigInt(natural(row.maxStaleness)) });
  }
  const kept = list(evidence.keptTokens, 32).map(address);
  const keep = new Set(kept);
  if (kept.length !== Math.min(32, tokens.size) || keep.size !== kept.length || kept.some((token) => !tokens.has(token))) invalid();
  const balances = new Map<Hex, bigint>();
  for (const [key, value] of Object.entries(record(input.balances))) {
    const token = address(key);
    if (!tokens.has(token) || balances.has(token)) invalid();
    balances.set(token, decimal(value));
  }
  const native = record(input.native);
  if (typeof native.symbol !== "string" || !/^[A-Za-z0-9.]{1,16}(?![\s\S])/.test(native.symbol)) invalid();
  const nativeExcluded = { symbol: native.symbol, balanceRaw: decimal(native.balanceRaw).toString() };
  const reasons = new Set<string>();
  for (const reason of list(input.extraPartialReasons ?? [], 32)) {
    if (typeof reason !== "string" || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?![\s\S])/.test(reason)) invalid();
    reasons.add(reason);
  }
  const facts = readFacts(input, vault, natural(summary.asOf.block));
  const flows = cashflows(vault, facts);
  const price = priceBook(input.rounds);
  const deposited = new Map<Hex, bigint>(), withdrawn = new Map<Hex, bigint>(), replay = new Map<Hex, bigint>();
  let totalIn = 0n, totalOut = 0n;
  for (const fact of facts) {
    switch (fact.kind) {
      case "transfer":
        if (fact.from !== fact.to) add(replay, fact.token, 0n);
        break;
      case "executed":
        add(replay, fact.tokenIn, -fact.paid);
        add(replay, fact.tokenOut, fact.got);
        break;
      case "withdrawn":
        if (!tokens.has(fact.token)) invalid();
        break;
    }
  }
  for (const flow of flows) {
    add(flow.kind === "deposit" ? deposited : withdrawn, flow.token, flow.amount);
    add(replay, flow.token, flow.kind === "deposit" ? flow.amount : -flow.amount);
    const meta = tokens.get(flow.token);
    if (!meta) invalid();
    const mark = price(meta, flow.time);
    if (mark.status !== "fresh") reasons.add("flow-unpriced");
    else if (flow.kind === "deposit") totalIn += usd(flow.amount, mark.e8, meta.decimals);
    else totalOut += usd(flow.amount, mark.e8, meta.decimals);
  }
  if ([...replay.keys()].some((token) => !tokens.has(token))) invalid();
  let rows: SummaryTokenBalance[] = [];
  for (const [token, meta] of tokens) {
    const read = balances.get(token);
    if (!replay.has(token) && (read === undefined || read === 0n)) continue;
    const replayed = replay.get(token) ?? 0n;
    const balance = read ?? (replayed < 0n ? 0n : replayed);
    if (read === undefined) reasons.add("balance-unread");
    else if (read !== replayed) reasons.add("balance-replay-mismatch");
    const mark = price(meta, now);
    const worth = balance === 0n ? 0n : mark.status === "fresh" ? usd(balance, mark.e8, meta.decimals) : null;
    if (worth === null) reasons.add(mark.status === "missing" ? "price-missing" : "price-stale");
    rows.push({ token, symbol: meta.symbol, decimals: meta.decimals, depositedRaw: (deposited.get(token) ?? 0n).toString(),
      withdrawnRaw: (withdrawn.get(token) ?? 0n).toString(), balanceNowRaw: balance.toString(),
      priceE8: mark.status === "missing" ? null : mark.e8.toString(),
      priceRoundId: mark.status === "missing" ? null : mark.round.id.toString(),
      priceUpdatedAt: mark.status === "missing" ? null : mark.round.updatedAt.toString(),
      priceStatus: mark.status, worthTodayUsdE6: worth?.toString() ?? null });
  }
  const visible = rows.filter((row) => keep.has(address(row.token)));
  const truncated = visible.length !== rows.length;
  if (truncated) {
    rows = visible;
    reasons.add("tokens-truncated");
  }
  let worth = 0n;
  let oldest: bigint | undefined;
  for (const row of rows) {
    if (row.worthTodayUsdE6 === null || row.priceUpdatedAt === null) continue;
    const tokenWorth = BigInt(row.worthTodayUsdE6);
    worth += tokenWorth;
    const countsForOldest = truncated ? tokenWorth > 0n : row.balanceNowRaw !== "0";
    if (countsForOldest) {
      const at = BigInt(row.priceUpdatedAt);
      oldest = oldest === undefined ? at : min(at, oldest);
    }
  }
  const net = totalIn - totalOut;
  const gain = worth - net;
  let held: bigint | null = null;
  if (reasons.size === 0) {
    const shadow = holding(flows, tokens, price, now);
    if (shadow === undefined) reasons.add("hold-unpriced");
    else if (shadow >= 0n) held = shadow;
  }
  const money: SummaryMoney = {
    worthTodayUsdE6: worth.toString(), totalDepositedUsdE6: totalIn.toString(), totalWithdrawnUsdE6: totalOut.toString(),
    netDepositedUsdE6: net.toString(), gainLossUsdE6: gain.toString(), gainLossBps: net > 0n ? (gain * 10_000n / net).toString() : null,
    holdDepositsNowUsdE6: held?.toString() ?? null, marketMoveUsdE6: held === null ? null : (held - net).toString(),
    planTradesEffectUsdE6: held === null ? null : (worth - held).toString(), byToken: rows,
    pricing: { partial: reasons.size > 0, partialReasons: [...reasons].sort(), oldestPriceAt: oldest?.toString() ?? null },
    nativeExcluded,
  };
  return { money, tokens, facts, price, now, plan: evidence.plan };
}

/** Oversells clamp the basis position but keep full proceeds and inventory deltas in the plan result. */
export function recomputePlanBook(fills: readonly BasisFill[], prices: BasisPrices) {
  let bought = 0n, sold = 0n, paid = 0n, received = 0n, units = 0n;
  let oversell = false;
  const clamped = fills.map((fill): BasisFill => {
    if (fill.paid < 0n || fill.got < 0n) invalid();
    if (fill.side === "buy") {
      paid += fill.paid;
      bought += fill.got;
      units += fill.got;
      return fill;
    }
    if (fill.side !== "sell") invalid();
    sold += fill.paid;
    received += fill.got;
    const removed = min(units, fill.paid);
    if (removed !== fill.paid) oversell = true;
    units -= removed;
    return { ...fill, paid: removed };
  });
  const position = computePosition(clamped);
  const value = evaluatePosition(position, prices, 0n);
  const result = usd(received - paid, prices.stableE8, prices.stableDecimals) +
    usd(bought - sold, prices.assetE8, prices.assetDecimals);
  return {
    units: position.units.toString(), cost: position.cost.toString(), bought: bought.toString(), sold: sold.toString(),
    realized: position.realized.toString(), paid: paid.toString(), received: received.toString(), oversell,
    avgCostE8: oversell || !value.hasPosition ? null : value.avgCostE8.toString(),
    basisE8: oversell ? null : value.basisE8.toString(), valueE8: value.valueE8.toString(),
    upBps: oversell || !value.hasPosition ? null : value.upBps.toString(), resultSinceHireUsdE6: result.toString(),
  };
}

function planFills(asset: Hex, stable: Hex, grants: readonly BookGrant[], facts: readonly Fact[]) {
  const pairs = new Set(grants.filter(({ tokenIn, tokenOut }) => {
    const a = address(tokenIn), b = address(tokenOut);
    return (a === stable && b === asset) || (a === asset && b === stable);
  }).map(({ grantId }) => decimal(grantId).toString()));
  if (pairs.size === 0 || stable === asset) invalid();
  const fills: (BasisFill & { hash: Hex })[] = [];
  for (const fact of facts) {
    if (fact.kind !== "executed") continue;
    if (fact.grantId === undefined) invalid();
    if (!pairs.has(fact.grantId)) continue;
    if (fact.tokenIn === stable && fact.tokenOut === asset) {
      fills.push({ side: "buy", paid: fact.paid, got: fact.got, hash: fact.txHash });
    } else if (fact.tokenIn === asset && fact.tokenOut === stable) {
      fills.push({ side: "sell", paid: fact.paid, got: fact.got, hash: fact.txHash });
    }
  }
  return fills;
}

type Compare = (path: string, expected: Value, reported: unknown) => void;

const moneyFields = ["worthTodayUsdE6", "totalDepositedUsdE6", "totalWithdrawnUsdE6", "netDepositedUsdE6", "gainLossUsdE6",
  "gainLossBps", "holdDepositsNowUsdE6", "marketMoveUsdE6", "planTradesEffectUsdE6"] as const;
const tokenFields = ["token", "symbol", "decimals", "depositedRaw", "withdrawnRaw", "balanceNowRaw", "priceE8",
  "priceRoundId", "priceUpdatedAt", "priceStatus", "worthTodayUsdE6"] as const;
const bookFields = ["fills", "fingerprint", "units", "cost", "bought", "sold", "realized", "avgCostE8", "basisE8",
  "valueE8", "upBps", "resultSinceHireUsdE6", "vaultHoldsRaw", "oversell"] as const;

function compareBook(compare: Compare, path: string, row: PlanAsset, grants: readonly BookGrant[], proof: ReturnType<typeof recompute>) {
  const asset = proof.tokens.get(address(row.asset.address));
  const stable = proof.tokens.get(address(row.stable.address));
  if (!asset || !stable) invalid();
  compare(path + ".asset.decimals", asset.decimals, row.asset.decimals);
  compare(path + ".stable.decimals", stable.decimals, row.stable.decimals);
  const fills = planFills(asset.address, stable.address, grants, proof.facts);
  const assetPrice = proof.price(asset, proof.now), stablePrice = proof.price(stable, proof.now);
  if (assetPrice.status === "missing" || stablePrice.status === "missing" ||
      assetPrice.e8 > maxInt64 || stablePrice.e8 > maxInt64) {
    compare(path + ".price", null, row.price);
    compare(path + ".book", null, row.book);
    return fills.length === 0;
  }
  compare(path + ".price.assetE8", assetPrice.e8.toString(), row.price?.assetE8);
  compare(path + ".price.stableE8", stablePrice.e8.toString(), row.price?.stableE8);
  compare(path + ".price.roundId", assetPrice.round.id.toString(), row.price?.roundId);
  compare(path + ".price.updatedAt", assetPrice.round.updatedAt.toString(), row.price?.updatedAt);
  if (fills.length === 0 || assetPrice.e8 === 0n || stablePrice.e8 === 0n) {
    compare(path + ".book", null, row.book);
    return fills.length === 0;
  }
  const prices = { assetE8: assetPrice.e8, stableE8: stablePrice.e8, assetDecimals: asset.decimals, stableDecimals: stable.decimals };
  const book: PlanBook = {
    ...recomputePlanBook(fills, prices),
    fills: fills.length, fingerprint: fillFingerprint(fills.map((fill) => fill.hash)),
    vaultHoldsRaw: proof.money.byToken.find((token) => token.token === asset.address)?.balanceNowRaw ?? "0",
  };
  for (const key of bookFields) compare(path + ".book." + key, book[key], row.book?.[key]);
  return assetPrice.status === "fresh" && stablePrice.status === "fresh";
}

/** Check the summary arithmetic against the indexer's raw inputs. Partial evidence leaves the check unavailable. */
export function verifyMoney(summary?: MoneySummary | null): MoneyVerification {
  const fields: MoneyVerificationField[] = [];
  if (!summary?.verification) return { status: "unavailable", fields };
  const compare: Compare = (field, expected, reported) => {
    const shown = reported === null || typeof reported === "string" || typeof reported === "number" ||
      typeof reported === "boolean" ? reported : undefined;
    fields.push({ field, status: expected === reported ? "match" : "mismatch", expected, reported: shown });
  };
  try {
    const proof = recompute(summary);
    const expected = proof.money;
    const actual = summary.money;
    for (const field of moneyFields) compare("money." + field, expected[field], actual[field]);
    compare("money.byToken.length", expected.byToken.length, actual.byToken.length);
    for (const [index, row] of expected.byToken.entries()) {
      for (const key of tokenFields) compare(`money.byToken[${index}].${key}`, row[key], actual.byToken[index]?.[key]);
    }
    compare("money.pricing.partial", expected.pricing.partial, actual.pricing.partial);
    compare("money.pricing.partialReasons", JSON.stringify(expected.pricing.partialReasons), JSON.stringify(actual.pricing.partialReasons));
    compare("money.pricing.oldestPriceAt", expected.pricing.oldestPriceAt, actual.pricing.oldestPriceAt);
    compare("money.nativeExcluded.symbol", expected.nativeExcluded.symbol, actual.nativeExcluded.symbol);
    compare("money.nativeExcluded.balanceRaw", expected.nativeExcluded.balanceRaw, actual.nativeExcluded.balanceRaw);
    let complete = !expected.pricing.partial;
    if (proof.plan === null) {
      compare("plan.id", null, summary.plan === null ? null : summary.plan?.planId);
    } else {
      const plan = record(proof.plan);
      const assets = list(plan.assets, 16).map(address);
      compare("plan.id", hash(plan.id), summary.plan?.planId ?? null);
      compare("plan.assets.length", assets.length, summary.plan?.assets.length);
      if (assets.length === 0) {
        fields.push({ field: "plan.assets", status: "unavailable" });
        complete = false;
      }
      for (const [index, asset] of assets.entries()) {
        compare(`plan.assets[${index}].asset.address`, asset, summary.plan?.assets[index]?.asset.address);
      }
      const reportedPlan = summary.plan;
      if (reportedPlan) {
        for (const [index, row] of reportedPlan.assets.entries()) {
          if (!compareBook(compare, `plan.assets[${index}]`, row, reportedPlan.grants, proof)) {
            fields.push({ field: `plan.assets[${index}].book`, status: "unavailable" });
            complete = false;
          }
        }
      }
    }
    if (fields.some((field) => field.status === "mismatch")) return { status: "mismatch", fields };
    return complete ? { status: "match", fields, badgeLabel: MONEY_MATCH_BADGE } : { status: "unavailable", fields };
  } catch {
    return { status: fields.some((field) => field.status === "mismatch") ? "mismatch" : "unavailable", fields };
  }
}
