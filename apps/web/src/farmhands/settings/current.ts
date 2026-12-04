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
};
type Candidate<T> =
  | CurrentFarmhandSettings<T>
  | (Pick<CurrentFarmhandSettings<T>, "blockNumber" | "transactionIndex" | "grantIds"> & { source: "retry" });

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
    if (hint.farmhand ? farmhand !== hint.farmhand : !currentFarmhands.some((id) => id === farmhand)) return undefined;
    const settings = validate(decoded.value);
    const owner = await client.readContract({
      address: vault, abi: frogVaultAbi, functionName: "owner", blockTag: "latest",
    });
    const sender = await matchesOwner(tx.from, owner);
    if (sender === "not-owner") return undefined;
    const receiptSender = tx.from.toLowerCase() === receipt.from.toLowerCase() ? sender : await matchesOwner(receipt.from, owner);
    if (receiptSender === "not-owner") return undefined;
    const position = { blockNumber: receipt.blockNumber, transactionIndex: receipt.transactionIndex, grantIds };
    if (sender === "retry" || receiptSender === "retry") return { ...position, source: "retry" };
    return {
      ...position, settings, settingsHash: decoded.settingsHash, transactionHash: hint.hash, source,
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
  { config, vault, transactionHash, farmhand, activity = [], liveGrantIds = [], scanRecent = true, validate, signal }: ReadCurrentSettings<T>,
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
  // Prefer candidates consistent with liveGrantIds (created a live grant, or settings-only with no GrantCreated logs)
  // over hire transactions whose grants were all revoked or expired.
  const isConsistentWithLive = (candidate: Candidate<T>): boolean => {
    if (liveSet.size === 0) return true;
    const ids = candidate.grantIds;
    if (!ids || ids.length === 0) return true;
    return ids.some((id) => liveSet.has(id));
  };
  const newest = (found: readonly (Candidate<T> | undefined)[]) =>
    found.reduce<Candidate<T> | null>((best, current) => {
      if (!current) return best;
      if (!best) return current;
      const currentOk = isConsistentWithLive(current);
      const bestOk = isConsistentWithLive(best);
      if (currentOk !== bestOk) return currentOk ? current : best;
      if (current.blockNumber !== best.blockNumber) return current.blockNumber > best.blockNumber ? current : best;
      if (current.transactionIndex !== best.transactionIndex) return current.transactionIndex > best.transactionIndex ? current : best;
      return best.source === "retry" ? current : best;
    }, null);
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
  return current;
}
