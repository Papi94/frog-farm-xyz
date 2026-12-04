import { getAbiItem, isHex, size, toEventSelector, type Address, type Hex, type PublicClient } from "viem";
import { HIRE_ROSTER } from "@/config/hireRegistry";
import type { ChainConfig } from "@/config/chains";
import { frogVaultAbi } from "@/abi";
import { scanLogRanges, scanRanges, sortActivity, type ActivityItem } from "@/lib/chainReads";
import { checkIndexerChain, readIndexerJson } from "@/lib/reports/indexer";
import { object } from "@/lib/reports/json";
import { withRouteDeadline } from "@/lib/routeAvailability";
import { HIRE_READ_TIMEOUT_MS } from "./chainFacts";
import type { FarmhandSettings } from "./validation";
import { decodeSettingsCalldata } from "./transaction";

const MAX_ACTIVITY_CANDIDATES = 8;
const MAX_SETTINGS_RESPONSE_BYTES = 256 * 1024;
const HEDERA_MIRROR_URLS = {
  295: "https://mainnet.mirrornode.hedera.com",
  296: "https://testnet.mirrornode.hedera.com",
} as const;
const LONG_ZERO_ADDRESS = /^0x0{24}([0-9a-f]{16})$/i;
const ownerEvents = [
  getAbiItem({ abi: frogVaultAbi, name: "GrantCreated" }),
  getAbiItem({ abi: frogVaultAbi, name: "AdapterSet" }),
] as const;
const ownerTopics: readonly Hex[] = ownerEvents.map((event) => toEventSelector(event));
type SettingsReader = Pick<PublicClient, "getTransaction" | "getTransactionReceipt" | "getBlockNumber" | "getLogs" | "readContract">;
type SettingsChainConfig = ChainConfig & { mirrorUrl?: string };
type OwnerMatcher = (sender: Address, owner: Address) => Promise<boolean>;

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
};
export type ReadCurrentSettings<T> = {
  config: SettingsChainConfig;
  vault: Address;
  /** Supply the confirmed hire or settings-update hash when available. */
  transactionHash?: Hex;
  farmhand?: Farmhand;
  activity?: readonly ActivityItem[];
  validate: (value: unknown) => T;
  signal: AbortSignal;
};

const isHash = (value: unknown): value is Hex => typeof value === "string" && isHex(value, { strict: true }) && size(value) === 32;

function ownerMatcher(config: SettingsChainConfig, signal: AbortSignal): OwnerMatcher {
  const mirrorUrl = config.id === 295 || config.id === 296 ? config.mirrorUrl ?? HEDERA_MIRROR_URLS[config.id] : undefined;
  const aliases = new Map<string, Promise<string | undefined>>();
  return async (sender, owner) => {
    const ownerAddress = owner.toLowerCase();
    if (sender.toLowerCase() === ownerAddress) return true;
    const longZero = LONG_ZERO_ADDRESS.exec(sender);
    if (!mirrorUrl || !longZero) return false;

    const account = `0.0.${BigInt(`0x${longZero[1]}`)}`;
    let alias = aliases.get(account);
    if (!alias) {
      alias = readIndexerJson(new URL(mirrorUrl), `/api/v1/accounts/${account}`, MAX_SETTINGS_RESPONSE_BYTES, signal)
        .then((body) => object(body) && typeof body.evm_address === "string" ? body.evm_address.toLowerCase() : undefined)
        .catch(() => undefined);
      aliases.set(account, alias);
    }
    return await alias === ownerAddress;
  };
}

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
): Promise<CurrentFarmhandSettings<T> | undefined> {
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
    const owner = await client.readContract({
      address: vault, abi: frogVaultAbi, functionName: "owner", blockTag: "latest",
    });
    if (!await matchesOwner(tx.from, owner) || !await matchesOwner(receipt.from, owner)) return undefined;
    const decoded = decodeSettingsCalldata(tx.input);
    if (hint.settingsHash && hint.settingsHash.toLowerCase() !== decoded.settingsHash.toLowerCase()) return undefined;
    const farmhand = object(decoded.value) ? decoded.value.farmhand : undefined;
    if (hint.farmhand ? farmhand !== hint.farmhand : !currentFarmhands.some((id) => id === farmhand)) return undefined;
    return {
      settings: validate(decoded.value), settingsHash: decoded.settingsHash,
      transactionHash: hint.hash, blockNumber: receipt.blockNumber, transactionIndex: receipt.transactionIndex, source,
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
  { config, vault, transactionHash, farmhand, activity = [], validate, signal }: ReadCurrentSettings<T>,
): Promise<CurrentFarmhandSettings<T> | null> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(HIRE_READ_TIMEOUT_MS)]);
  const matchesOwner = ownerMatcher(config, deadline);
  let available: CurrentFarmhandSettings<T> | null = null;
  const fallback = () => available;
  const hints = new Set(activity.filter(({ kind }) => kind === "GrantCreated" || kind === "AdapterSet")
    .flatMap(({ transactionHash }) => transactionHash ? [transactionHash] : []));
  const hashes = [...(transactionHash ? [transactionHash] : []), ...[...hints].slice(0, MAX_ACTIVITY_CANDIDATES)];
  const candidates = [...new Map(hashes.map((hash) => [hash.toLowerCase(), hash])).values()];
  const verify = (hashes: readonly Hex[]) => Promise.all(hashes.map((hash) => readCandidate(client, vault, { hash, farmhand }, matchesOwner, "chain", validate)));
  const newest = (found: readonly (CurrentFarmhandSettings<T> | undefined)[]) =>
    found.reduce<CurrentFarmhandSettings<T> | null>((best, current) =>
      current && (!best || current.blockNumber > best.blockNumber ||
        (current.blockNumber === best.blockNumber && current.transactionIndex > best.transactionIndex)) ? current : best, null);
  const indexer = withRouteDeadline(readIndexerHints(config, vault, farmhand, deadline)
    .then(async (hints) => newest(await Promise.all(hints.map((hint) => readCandidate(client, vault, hint, matchesOwner, "indexer", validate)))))
    .catch(() => null), () => null, 3_000);
  return withRouteDeadline(Promise.all([verify(candidates), indexer]).then(async ([found, indexed]) => {
    signal.throwIfAborted();
    available = newest([indexed ?? undefined, ...found]);
    if (indexed || activity.length) return available;
    try {
      const recent = await recentHireHashes(client, config, vault);
      return newest([available ?? undefined, ...await verify(recent.filter((hash) => !candidates.includes(hash)))]);
    } catch {
      return available;
    }
  }), fallback, HIRE_READ_TIMEOUT_MS);
}
