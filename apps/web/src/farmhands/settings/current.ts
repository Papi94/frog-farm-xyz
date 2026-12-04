import { decodeEventLog, getAbiItem, isHex, size, toEventSelector, type Address, type Hex, type PublicClient } from "viem";
import { HIRE_ROSTER } from "@/config/hireRegistry";
import type { ChainConfig } from "@/config/chains";
import { frogVaultAbi } from "@/abi";
import { scanLogRanges, scanRanges, sortActivity, type ActivityItem } from "@/lib/chainReads";
import { checkIndexerChain, readIndexerJson } from "@/lib/reports/indexer";
import { object } from "@/lib/reports/json";
import { withRouteDeadline } from "@/lib/routeAvailability";
import { HIRE_READ_TIMEOUT_MS } from "./chainFacts";
import { MIRROR_TIMEOUT_MS, settingsOwnerMatcher } from "./sender";
import type { FarmhandSettings } from "./validation";
import { decodeSettingsCalldata } from "./transaction";

const MAX_ACTIVITY_CANDIDATES = 8;
const MAX_SETTINGS_RESPONSE_BYTES = 256 * 1024;
const resolvedAliases = new Map<string, Address>();
const ownerEvents = [
  getAbiItem({ abi: frogVaultAbi, name: "GrantCreated" }),
  getAbiItem({ abi: frogVaultAbi, name: "AdapterSet" }),
] as const;
const ownerTopics: readonly Hex[] = ownerEvents.map((event) => toEventSelector(event));
type SettingsReader = Pick<PublicClient, "getTransaction" | "getTransactionReceipt" | "getBlockNumber" | "getLogs" | "readContract">;
export type SettingsChainConfig = ChainConfig & { mirrorUrl?: string };
type OwnerMatcher = ReturnType<typeof settingsOwnerMatcher>["match"];

type Farmhand = FarmhandSettings["farmhand"];
const currentFarmhands = HIRE_ROSTER.flatMap((entry) => entry.mode === "basket" ? [entry.id] : []);
const isHistoricalFarmhand = (value: unknown): value is Farmhand =>
  value === "balancer" || currentFarmhands.some((id) => id === value);
type IndexedHint = { hash: Hex; settingsHash?: Hex; farmhand?: Farmhand };
export type CurrentFarmhandSettings<T> = {
  settings: T;
  settingsHash: Hex;
  transactionHash: Hex;
  blockNumber: bigint;
  transactionIndex: number;
  source: "indexer" | "chain";
  /** Grant IDs emitted by GrantCreated logs in this settings transaction, when any. */
  grantIds?: readonly bigint[];
  /** Verified Farmhand slug decoded from the on-chain settings payload. */
  farmhand?: Farmhand;
};
type Candidate<T> =
  | (CurrentFarmhandSettings<T> & { receipt: Awaited<ReturnType<SettingsReader["getTransactionReceipt"]>> })
  | (Pick<CurrentFarmhandSettings<T>, "blockNumber" | "transactionIndex" | "grantIds" | "farmhand"> & { source: "retry" });

export class SettingsOwnerCheckRetryError extends Error {
  constructor() {
    super("Couldn’t check the settings sender. Try again.");
    this.name = "SettingsOwnerCheckRetryError";
  }
}
export type ReadCurrentSettings<T> = {
  config: SettingsChainConfig;
  vault: Address;
  /** Supply the confirmed hire or settings-update hash when available. */
  transactionHash?: Hex;
  farmhand?: Farmhand;
  /** Verified summary plan Farmhand matching live grants, used to reject unrelated settings-only txs. */
  expectedFarmhand?: Farmhand;
  activity?: readonly ActivityItem[];
  /** Live hosted grant IDs on this vault, used to prefer settings bound to active permits over revoked plans. */
  liveGrantIds?: readonly bigint[];
  /** Verify the supplied transaction and indexer hints without scanning historical RPC logs. */
  scanRecent?: boolean;
  validate: (value: unknown) => T;
  signal: AbortSignal;
};

const isHash = (value: unknown): value is Hex => typeof value === "string" && isHex(value, { strict: true }) && size(value) === 32;

/** Only take a lookup hint from the indexer. The app retrieves and verifies the actual calldata on chain. */
async function readIndexerHints(config: ChainConfig, vault: Address, farmhand: Farmhand | undefined, signal: AbortSignal): Promise<IndexedHint[]> {
  if (!config.indexerUrl) return [];
  const base = new URL(config.indexerUrl);
  await checkIndexerChain(base, config.id, signal);
  const value = await readIndexerJson(base, `/v1/vaults/${vault}/settings`, MAX_SETTINGS_RESPONSE_BYTES, signal);
  if (!object(value) || value.chainId !== config.id || typeof value.vault !== "string" ||
      value.vault.toLowerCase() !== vault.toLowerCase() || !object(value.current)) return [];
  const current = value.current;
  const variants: readonly Farmhand[] = farmhand ? [farmhand] : currentFarmhands;
  return variants.flatMap((variant): IndexedHint[] => {
    const entry = current[variant];
    if (!object(entry) || entry.status !== "valid" || entry.farmhand !== variant ||
        !isHash(entry.txHash) || !isHash(entry.settingsHash)) return [];
    return [{ hash: entry.txHash, settingsHash: entry.settingsHash, farmhand: variant }];
  });
}

async function readCandidate<T>(
  client: SettingsReader, vault: Address, hint: IndexedHint, matchesOwner: OwnerMatcher,
  source: CurrentFarmhandSettings<T>["source"], validate: (value: unknown) => T,
): Promise<Candidate<T> | undefined> {
  try {
    const [tx, receipt] = await Promise.all([
      client.getTransaction({ hash: hint.hash }),
      client.getTransactionReceipt({ hash: hint.hash }),
    ]);
    if (tx.hash.toLowerCase() !== hint.hash.toLowerCase() || receipt.transactionHash.toLowerCase() !== hint.hash.toLowerCase() ||
        !tx.to || tx.to.toLowerCase() !== vault.toLowerCase() || receipt.to?.toLowerCase() !== vault.toLowerCase() ||
        receipt.status !== "success" || tx.blockNumber !== receipt.blockNumber) return undefined;
    const provesOwnerCall = receipt.logs.some((log) => log.address.toLowerCase() === vault.toLowerCase() &&
      log.topics[0] !== undefined && ownerTopics.includes(log.topics[0]));
    if (!provesOwnerCall) return undefined;
    const grantIds: bigint[] = [];
    for (const log of receipt.logs) {
      if (log.removed || log.address.toLowerCase() !== vault.toLowerCase()) continue;
      try {
        const decodedLog = decodeEventLog({
          abi: frogVaultAbi,
          data: log.data,
          topics: log.topics,
          strict: true,
          eventName: "GrantCreated",
        });
        grantIds.push(decodedLog.args.grantId);
      } catch {
        // Non-GrantCreated receipt logs (such as AdapterSet) are ignored here.
      }
    }
    const decoded = decodeSettingsCalldata(tx.input);
    if (hint.settingsHash && hint.settingsHash.toLowerCase() !== decoded.settingsHash.toLowerCase()) return undefined;
    const farmhand = object(decoded.value) ? decoded.value.farmhand : undefined;
    const matchedFarmhand = currentFarmhands.find((id) => id === farmhand);
    if (hint.farmhand ? farmhand !== hint.farmhand : !matchedFarmhand) return undefined;
    const settings = validate(decoded.value);
    const owner = await client.readContract({
      address: vault, abi: frogVaultAbi, functionName: "owner", blockTag: "latest",
    });
    const sender = await matchesOwner(tx.from, owner);
    if (sender === "not-owner") return undefined;
    const receiptSender = tx.from.toLowerCase() === receipt.from.toLowerCase() ? sender : await matchesOwner(receipt.from, owner);
    if (receiptSender === "not-owner") return undefined;
    const position = {
      blockNumber: receipt.blockNumber,
      transactionIndex: receipt.transactionIndex,
      grantIds,
      farmhand: matchedFarmhand,
    };
    if (sender === "retry" || receiptSender === "retry") return { ...position, source: "retry" };
    return {
      ...position, settings, settingsHash: decoded.settingsHash, transactionHash: hint.hash, source, receipt,
    };
  } catch {
    return undefined;
  }
}

async function recentHireHashes(client: SettingsReader, config: ChainConfig, vault: Address): Promise<Hex[]> {
  const head = await client.getBlockNumber({ cacheTime: 0 });
  const ranges = scanRanges(head, {
    startBlock: config.factoryDeployBlock, maxScanBlocks: config.maxScanBlocks, chunkBlocks: config.logChunkBlocks,
  });
  const logs = await scanLogRanges(ranges, (range) =>
    client.getLogs({ address: vault, events: ownerEvents, ...range, strict: true }), config.factoryScanLimits.rpcRequests);
  const events = sortActivity(logs.filter((log) => !log.removed && log.address.toLowerCase() === vault.toLowerCase())
    .map((log) => ({ ...log, kind: "GrantCreated" as const })));
  return [...new Set(events.flatMap(({ transactionHash }) => transactionHash ? [transactionHash] : []))].slice(0, MAX_ACTIVITY_CANDIDATES);
}

export async function readCurrentFarmhandSettings<T>(
  client: SettingsReader,
  { config, vault, transactionHash, farmhand, expectedFarmhand, activity = [], liveGrantIds = [], scanRecent = true, validate, signal }: ReadCurrentSettings<T>,
): Promise<CurrentFarmhandSettings<T> | null> {
  const timeout = config.id === 295 || config.id === 296 ? HIRE_READ_TIMEOUT_MS + MIRROR_TIMEOUT_MS : HIRE_READ_TIMEOUT_MS;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  const { match, hasPending } = settingsOwnerMatcher(config, deadline, resolvedAliases);
  let available: Candidate<T> | null = null;
  const liveSet = new Set(liveGrantIds);
  const hints = new Set(activity.filter(({ kind }) => kind === "GrantCreated" || kind === "AdapterSet")
    .flatMap(({ transactionHash }) => transactionHash ? [transactionHash] : []));
  const hashes = [...(transactionHash ? [transactionHash] : []), ...[...hints].slice(0, MAX_ACTIVITY_CANDIDATES)];
  const candidates = [...new Map(hashes.map((hash) => [hash.toLowerCase(), hash])).values()];
  const verify = (hashes: readonly Hex[]) => Promise.all(hashes.map((hash) => readCandidate(client, vault, { hash, farmhand }, match, "chain", validate)));
  const isNewerThan = (a: Candidate<T>, b: Candidate<T>): boolean => {
    if (a.blockNumber !== b.blockNumber) return a.blockNumber > b.blockNumber;
    if (a.transactionIndex !== b.transactionIndex) return a.transactionIndex > b.transactionIndex;
    return b.source === "retry" && a.source !== "retry";
  };
  const newest = (found: readonly (Candidate<T> | undefined)[]): Candidate<T> | null => {
    const valid = found.filter((entry): entry is Candidate<T> => entry !== undefined);
    if (valid.length === 0) return null;
    if (liveSet.size === 0) {
      return valid.reduce<Candidate<T> | null>((best, cur) => (!best || isNewerThan(cur, best) ? cur : best), null);
    }

    // First find the newest hire candidate whose GrantCreated logs actually issued at least one live grant.
    const liveHire = valid
      .filter((entry) => Boolean(entry.grantIds && entry.grantIds.length > 0 && entry.grantIds.some((id) => liveSet.has(id))))
      .reduce<Candidate<T> | null>((best, cur) => (!best || isNewerThan(cur, best) ? cur : best), null);

    // A settings-only transaction (no GrantCreated logs) can only update the currently active Farmhand:
    // require it to match the live hire's Farmhand (or verified summary's expectedFarmhand) and be newer than liveHire.
    const targetFarmhand = liveHire?.farmhand ?? expectedFarmhand;
    const consistent = valid.filter((entry) => {
      const ids = entry.grantIds;
      if (ids && ids.length > 0) return ids.some((id) => liveSet.has(id));
      // Settings-only candidate (empty GrantCreated ids): must match the active Farmhand when known
      // and never outrank a live hire from a different Farmhand.
      if (targetFarmhand) {
        if (entry.farmhand !== targetFarmhand) return false;
        if (liveHire && !isNewerThan(entry, liveHire)) return false;
        return true;
      }
      // Without a live hire candidate or verified expectedFarmhand, accept settings-only only when no live hire exists.
      return !liveHire;
    });

    const pool = consistent.length > 0 ? consistent : valid;
    return pool.reduce<Candidate<T> | null>((best, cur) => (!best || isNewerThan(cur, best) ? cur : best), null);
  };
  const indexer = withRouteDeadline(readIndexerHints(config, vault, farmhand, deadline).catch(() => []), () => [], 3_000)
    .then(async (hints) => newest(await Promise.all(hints.map((hint) => readCandidate(client, vault, hint, match, "indexer", validate)))));
  const current = await withRouteDeadline<Candidate<T> | null | "retry">(Promise.all([verify(candidates), indexer]).then(async ([found, indexed]) => {
    signal.throwIfAborted();
    available = newest([indexed ?? undefined, ...found]);
    if (indexed || activity.length || !scanRecent) return available;
    try {
      const recent = await recentHireHashes(client, config, vault);
      return newest([available ?? undefined, ...await verify(recent.filter((hash) => !candidates.includes(hash)))]);
    } catch {
      return available;
    }
  }), () => hasPending() ? "retry" : available, timeout);
  signal.throwIfAborted();
  if (current === "retry" || current?.source === "retry") throw new SettingsOwnerCheckRetryError();
  if (!current) return null;
  const { settings, settingsHash, transactionHash: hash, blockNumber, transactionIndex, source, grantIds, farmhand: resolvedFarmhand } = current;
  return {
    settings,
    settingsHash,
    transactionHash: hash,
    blockNumber,
    transactionIndex,
    source,
    ...(grantIds !== undefined ? { grantIds } : {}),
    ...(resolvedFarmhand !== undefined ? { farmhand: resolvedFarmhand } : {}),
  };
}

type HistoryHint = Required<IndexedHint> & { block: bigint; blockTime: bigint; txIndex: number; index: number };
const HISTORY_PAGE_SIZE = 20;
const MAX_HISTORY_PAGES = 10;
const nonnegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

async function readSettingsHistory(base: URL, config: ChainConfig, vault: Address, signal: AbortSignal) {
  const hints: HistoryHint[] = [];
  let offset = 0;
  let total: number | undefined;
  for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
    const value = await readIndexerJson(base, `/v1/vaults/${vault}/settings?offset=${offset}&limit=${HISTORY_PAGE_SIZE}`,
      MAX_SETTINGS_RESPONSE_BYTES, signal);
    if (!object(value) || value.chainId !== config.id || typeof value.vault !== "string" ||
        value.vault.toLowerCase() !== vault.toLowerCase() || !object(value.current) || !Array.isArray(value.history) ||
        !nonnegativeInteger(value.historyTotal) || value.historyOffset !== offset ||
        (total !== undefined && value.historyTotal !== total) ||
        value.history.length !== Math.min(HISTORY_PAGE_SIZE, value.historyTotal - offset)) return;
    total = value.historyTotal;
    for (const [index, entry] of value.history.entries()) {
      if (!object(entry) || entry.index !== offset + index) return;
      if (entry.status === "invalid") continue;
      if (entry.status !== "valid" || !isHash(entry.txHash) || !isHash(entry.settingsHash) ||
          !nonnegativeInteger(entry.block) || !nonnegativeInteger(entry.blockTime) || !nonnegativeInteger(entry.txIndex)) return;
      const farmhand = entry.farmhand;
      if (!isHistoricalFarmhand(farmhand)) continue;
      hints.push({
        hash: entry.txHash, settingsHash: entry.settingsHash, farmhand,
        block: BigInt(entry.block), blockTime: BigInt(entry.blockTime), txIndex: entry.txIndex, index: entry.index,
      });
    }
    offset += value.history.length;
    if (offset === total) {
      if (value.nextOffset !== null) return;
      const current = value.current;
      const consistent = [...currentFarmhands, "balancer"].every((farmhand) => {
        const last = hints.findLast((hint) => hint.farmhand === farmhand);
        const entry = current[farmhand];
        return last ? object(entry) && entry.status === "valid" && entry.farmhand === farmhand &&
          entry.index === last.index && entry.txHash === last.hash && entry.settingsHash === last.settingsHash : entry === undefined;
      });
      return consistent ? hints : undefined;
    }
    if (value.nextOffset !== offset) return;
  }
}

/** The indexer supplies historical lookup hints. The RPC proves the settings, position and time of each candidate. */
export function farmhandSettingsAt<T>(
  client: SettingsReader & Pick<PublicClient, "getBlock">, base: URL,
  { config, vault, validate, signal }: Pick<ReadCurrentSettings<T>, "config" | "vault" | "validate" | "signal">,
  grantId: bigint,
) {
  const timeout = config.id === 295 || config.id === 296 ? HIRE_READ_TIMEOUT_MS + MIRROR_TIMEOUT_MS : HIRE_READ_TIMEOUT_MS;
  let history: ReturnType<typeof readSettingsHistory> | undefined;
  const load = async (farmhand: string, deadline: AbortSignal) => {
    history ??= readSettingsHistory(base, config, vault, deadline);
    const hints = await history;
    if (!hints) return;
    const { match } = settingsOwnerMatcher(config, deadline, resolvedAliases);
    const records: { hash: Hex; at: bigint; createdGrant: boolean }[] = [];
    let previous: HistoryHint | undefined;
    for (const hint of hints.filter((entry) => entry.farmhand === farmhand)) {
      deadline.throwIfAborted();
      if (previous && (hint.block < previous.block || hint.blockTime < previous.blockTime ||
          (hint.block === previous.block && hint.txIndex <= previous.txIndex))) return;
      const candidate = await readCandidate(client, vault, hint, match, "indexer", validate);
      if (!candidate || candidate.source === "retry" ||
          candidate.blockNumber !== hint.block || candidate.transactionIndex !== hint.txIndex) return;
      const { timestamp } = await client.getBlock({ blockHash: candidate.receipt.blockHash });
      if (timestamp !== hint.blockTime) return;
      const createdGrant = candidate.receipt.logs.some((log) => {
        if (log.address.toLowerCase() !== vault.toLowerCase() || log.topics[0] !== ownerTopics[0]) return false;
        try {
          return decodeEventLog({ abi: frogVaultAbi, eventName: "GrantCreated", topics: log.topics, data: log.data }).args.grantId === grantId;
        } catch {
          return false;
        }
      });
      records.push({ hash: candidate.settingsHash, at: timestamp, createdGrant });
      previous = hint;
    }
    return records;
  };
  const byFarmhand = new Map<string, ReturnType<typeof load>>();
  return async (farmhand: string, checkedAt: bigint): Promise<Hex | undefined> => {
    if (!isHistoricalFarmhand(farmhand)) return;
    let pending = byFarmhand.get(farmhand);
    if (!pending) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
      pending = withRouteDeadline(load(farmhand, deadline).catch(() => undefined), () => undefined, timeout);
      byFarmhand.set(farmhand, pending);
    }
    const records = await pending;
    signal.throwIfAborted();
    const hire = records?.find((record) => record.createdGrant);
    if (!hire || checkedAt < hire.at) return;
    return records?.findLast((record) => record.at <= checkedAt)?.hash;
  };
}
