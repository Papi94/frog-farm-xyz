import type { Hex } from "viem";
import { object } from "@/lib/reports/json";

export const MAX_FACTS = 1_000;
export const MAX_TOKENS = 64;
export const MAX_ROUNDS = 2_000;

export function invalid(): never {
  throw new Error("Invalid money verification inputs.");
}

export function record(value: unknown): Record<string, unknown> {
  if (!object(value)) invalid();
  return value;
}

export function list(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit) invalid();
  return value;
}

export function natural(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) invalid();
  return value;
}

export function decimal(value: unknown, signed = false, digits = 78): bigint {
  const pattern = signed ? /^(0|-?[1-9][0-9]*)(?![\s\S])/ : /^(0|[1-9][0-9]*)(?![\s\S])/;
  if (typeof value !== "string" || value.length > digits + Number(signed && value.startsWith("-")) || !pattern.test(value)) invalid();
  return BigInt(value);
}

export function address(value: unknown): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-f]{40}(?![\s\S])/i.test(value)) invalid();
  return value.toLowerCase() as Hex;
}

export function hash(value: unknown): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}(?![\s\S])/i.test(value)) invalid();
  return value.toLowerCase() as Hex;
}

export const timestamp = (value: unknown) => decimal(value, false, 13);

type Location = { block: number; logIndex: number; txHash: Hex; time: bigint };
type Transfer = Location & { kind: "transfer"; token: Hex; from: Hex; to: Hex; amount: bigint };
type Withdrawal = Location & { kind: "withdrawn"; token: Hex; to: Hex; amount: bigint };
type Execution = Location & { kind: "executed"; tokenIn: Hex; tokenOut: Hex; paid: bigint; got: bigint; grantId?: string };
type OwnerCall = Location & { kind: "owner-call" };
export type Fact = Transfer | Withdrawal | Execution | OwnerCall;
type Flow = Location & { kind: "deposit" | "withdraw"; source: string; token: Hex; amount: bigint; counterparty: Hex };
type Deltas = Map<Hex, bigint>;

export function add(deltas: Deltas, token: Hex, amount: bigint) {
  deltas.set(token, (deltas.get(token) ?? 0n) + amount);
}

function location(row: Record<string, unknown>): Location {
  return { block: natural(row.block), logIndex: natural(row.logIndex), txHash: hash(row.txHash), time: timestamp(row.time) };
}

export function readFacts(input: Record<string, unknown>, vault: Hex, asOfBlock?: number): Fact[] {
  const transfers = list(input.transfers, MAX_FACTS);
  const events = list(input.events, MAX_FACTS - transfers.length);
  const facts: Fact[] = transfers.map((value) => {
    const row = record(value);
    const from = address(row.from), to = address(row.to);
    if (from !== vault && to !== vault) invalid();
    return { ...location(row), kind: "transfer", token: address(row.token), from, to, amount: decimal(row.amountRaw) };
  });
  for (const value of events) {
    const row = record(value);
    const loc = location(row);
    switch (row.kind) {
      case "executed":
        facts.push({ ...loc, kind: row.kind, tokenIn: address(row.tokenIn), tokenOut: address(row.tokenOut),
          paid: decimal(row.amountIn), got: decimal(row.amountOut),
          grantId: row.grantId === undefined ? undefined : decimal(row.grantId).toString() });
        break;
      case "withdrawn":
        facts.push({ ...loc, kind: row.kind, token: address(row.token), to: address(row.to), amount: decimal(row.amountRaw) });
        break;
      case "owner-call": facts.push({ ...loc, kind: row.kind }); break;
      default: invalid();
    }
  }
  facts.sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  for (const [index, fact] of facts.entries()) {
    const prev = facts[index - 1];
    if ((asOfBlock !== undefined && fact.block > asOfBlock) || (prev?.block === fact.block && prev.logIndex === fact.logIndex)) invalid();
  }
  return facts;
}

function flow(loc: Location, kind: Flow["kind"], source: string, token: Hex, amount: bigint, counterparty: Hex): Flow {
  return { block: loc.block, logIndex: loc.logIndex, txHash: loc.txHash, time: loc.time, kind, source, token, amount, counterparty };
}

function transferFlow(t: Transfer, vault: Hex, source: string, amount = t.amount): Flow {
  return t.to === vault ? flow(t, "deposit", "erc20-transfer", t.token, amount, t.from)
    : flow(t, "withdraw", source, t.token, amount, t.to);
}

// Check every group of Transfer logs preceding a vault event against the movement that the event explains.
function segmentFlows(vault: Hex, tx: readonly Fact[]): Flow[] | undefined {
  const flows: Flow[] = [];
  let transfers: Transfer[] = [];
  for (const event of [...tx, undefined]) {
    if (event?.kind === "transfer") {
      if (event.from !== event.to && event.amount > 0n) transfers.push(event);
      continue;
    }
    if (event?.kind === "executed" || event?.kind === "withdrawn") {
      const residual: Deltas = new Map();
      for (const t of transfers) add(residual, t.token, t.to === vault ? t.amount : -t.amount);
      if (event.kind === "executed") {
        add(residual, event.tokenIn, event.paid);
        add(residual, event.tokenOut, -event.got);
      } else if (event.to !== vault) {
        add(residual, event.token, event.amount);
      }
      if ([...residual.values()].some((amount) => amount !== 0n)) return;
    } else {
      const source = event?.kind === "owner-call" ? event.kind : "transfer-out";
      flows.push(...transfers.map((t) => transferFlow(t, vault, source)));
    }
    transfers = [];
  }
  return flows;
}

// When segment deltas disagree, net the whole transaction and allocate each residual to the corresponding logs.
function residualFlows(vault: Hex, tx: readonly Fact[]): Flow[] {
  const residue: Deltas = new Map();
  const inbound = new Map<Hex, Transfer[]>(), outbound = new Map<Hex, Transfer[]>();
  const paid = new Set<Hex>(), payers = new Set<Hex>(), recipients = new Set<Hex>(), swapTo = new Set<Hex>();
  let ownerCall = false;
  for (const fact of tx) {
    switch (fact.kind) {
      case "transfer": {
        if (fact.from === fact.to) break;
        const incoming = fact.to === vault;
        add(residue, fact.token, incoming ? fact.amount : -fact.amount);
        const groups = incoming ? inbound : outbound;
        const transfers = groups.get(fact.token) ?? [];
        transfers.push(fact);
        groups.set(fact.token, transfers);
        if (incoming) payers.add(fact.from);
        else paid.add(fact.to);
        break;
      }
      case "executed":
        add(residue, fact.tokenIn, fact.paid);
        add(residue, fact.tokenOut, -fact.got);
        for (const t of outbound.get(fact.tokenIn) ?? []) swapTo.add(t.to);
        break;
      case "withdrawn":
        if (fact.to !== vault && fact.amount > 0n) {
          add(residue, fact.token, fact.amount);
          recipients.add(fact.to);
        }
        break;
      case "owner-call": ownerCall = true; break;
    }
  }
  const flows: Flow[] = [];
  for (const [token, amount] of residue) {
    const incoming = amount > 0n;
    const transfers = (incoming ? inbound : outbound).get(token) ?? [];
    const preferred = (t: Transfer) => incoming ? !paid.has(t.from) :
      !payers.has(t.to) && !recipients.has(t.to) && !swapTo.has(t.to);
    let left = incoming ? amount : -amount;
    for (const t of [...transfers.filter(preferred), ...transfers.filter((t) => !preferred(t))]) {
      if (left === 0n) break;
      const used = t.amount < left ? t.amount : left;
      if (used > 0n) flows.push(transferFlow(t, vault, ownerCall ? "owner-call" : "transfer-out", used));
      left -= used;
    }
  }
  return flows;
}

export function cashflows(vault: Hex, facts: readonly Fact[]): Flow[] {
  const flows: Flow[] = [];
  for (let start = 0; start < facts.length;) {
    const first = facts[start];
    let end = start + 1;
    while (end < facts.length && facts[end].txHash === first.txHash && facts[end].block === first.block) end++;
    const tx = facts.slice(start, end);
    const external = segmentFlows(vault, tx) ?? residualFlows(vault, tx);
    for (const fact of tx) {
      if (fact.kind === "withdrawn" && fact.to !== vault && fact.amount > 0n) {
        external.push(flow(fact, "withdraw", "vault-withdraw", fact.token, fact.amount, fact.to));
      }
    }
    flows.push(...external.sort((a, b) => a.logIndex - b.logIndex));
    start = end;
  }
  return flows;
}
