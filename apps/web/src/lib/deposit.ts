import {
  decodeFunctionResult, encodeFunctionData, getAddress, isAddress, maxUint256, zeroAddress,
  type Address, type Hex, type PublicClient,
} from "viem";
import { erc20Abi, frogVaultAbi } from "@/abi";
import { parseAmount, shortAddress } from "./format";

export type DepositAsset = { symbol: string; decimals: number } & (
  | { kind: "native" }
  | { kind: "erc20"; address: Address; allowed: boolean; configured?: boolean }
);
export type DepositPreview = Readonly<{
  vault: Address;
  account: Address;
  chainId: number;
  to: Address;
  data: Hex;
  value: bigint;
  amount: bigint;
  asset: Readonly<DepositAsset>;
}>;

function nonzero(address: string): Address {
  if (!isAddress(address, { strict: false }) || address.toLowerCase() === zeroAddress) {
    throw new Error("A non-zero address is required.");
  }
  return getAddress(address);
}

function transferCall(vault: Address, asset: DepositAsset, amount: bigint) {
  if (asset.kind === "native") return { to: vault, data: "0x" as Hex, value: amount };
  const to = nonzero(asset.address);
  if (to === vault) throw new Error("The token contract cannot be the vault.");
  if (!asset.allowed && !asset.configured) throw new Error("This token is not configured for this network or on the vault’s whitelist.");
  return {
    to, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [vault, amount] }), value: 0n,
  };
}

export function buildDeposit(input: {
  chainId: number; vault: Address; account: Address; asset: DepositAsset; amount: string;
}): DepositPreview {
  const vault = nonzero(input.vault);
  const account = nonzero(input.account);
  const asset = { ...input.asset };
  if (account === vault) throw new Error("The owner wallet and vault must be different addresses.");
  if (!Number.isInteger(asset.decimals) || asset.decimals < 0 || asset.decimals > 255) throw new Error("Invalid asset decimals.");
  const amount = parseAmount(input.amount, asset.decimals);
  if (!amount || amount > maxUint256) throw new Error(`Enter a positive amount with up to ${asset.decimals} decimal places.`);
  // Hedera’s relay takes weibars but consensus transfers are exact only in whole tinybars.
  if (asset.kind === "native" && (input.chainId === 295 || input.chainId === 296) && amount % 10_000_000_000n !== 0n) {
    throw new Error("Enter a native HBAR amount with up to 8 decimal places.");
  }
  return { chainId: input.chainId, vault, account, asset: { ...asset }, amount, ...transferCall(vault, asset, amount) };
}

function isConfiguredToken(token: Address, configuredTokens?: readonly Address[]): boolean {
  return Boolean(configuredTokens?.some((entry) => entry.toLowerCase() === token.toLowerCase()));
}

async function readTokenAllowed(client: Pick<PublicClient, "readContract">, vault: Address, token: Address): Promise<boolean> {
  const { allowed } = await client.readContract({ abi: frogVaultAbi, address: vault, functionName: "getToken", args: [token] });
  return allowed;
}

export async function readDepositToken(
  client: Pick<PublicClient, "readContract">,
  vault: Address,
  address: string,
  configuredTokens?: readonly Address[],
): Promise<DepositAsset> {
  const token = nonzero(address.trim());
  const configured = isConfiguredToken(token, configuredTokens);
  const allowed = await readTokenAllowed(client, vault, token);
  if (!allowed && !configured) throw new Error("This token is not configured for this network or on the vault’s whitelist.");
  const [decimals, symbol] = await Promise.all([
    client.readContract({ abi: erc20Abi, address: token, functionName: "decimals" }),
    client.readContract({ abi: erc20Abi, address: token, functionName: "symbol" }).catch(() => shortAddress(token)),
  ]);
  return {
    kind: "erc20",
    address: token,
    decimals,
    symbol: symbol.trim().slice(0, 24) || shortAddress(token),
    allowed,
    ...(configured ? { configured: true } : {}),
  };
}

/** Recheck authority and simulate the exact wallet request. Legacy ERC-20s can return no bytes. */
export async function simulateDeposit(
  client: Pick<PublicClient, "readContract" | "call">,
  preview: DepositPreview,
  configuredTokens?: readonly Address[],
): Promise<void> {
  const { account, vault, asset, amount, to, data, value } = preview;
  const expected = transferCall(vault, asset, amount);
  if (to !== expected.to || data !== expected.data || value !== expected.value) {
    throw new Error("The deposit transaction does not match the reviewed vault and amount.");
  }
  const owner = await client.readContract({ abi: frogVaultAbi, address: vault, functionName: "owner" });
  if (owner.toLowerCase() !== account.toLowerCase()) throw new Error("The connected wallet no longer owns this vault.");
  if (asset.kind === "erc20") {
    const configured = isConfiguredToken(asset.address, configuredTokens);
    const allowed = configured ? true : await readTokenAllowed(client, vault, asset.address);
    if (!allowed) throw new Error("This token is not configured for this network or on the vault’s whitelist.");
    const decimals = await client.readContract({ abi: erc20Abi, address: asset.address, functionName: "decimals" });
    if (decimals !== asset.decimals) throw new Error("The token’s decimals changed. Build a fresh review.");
  }
  const result = await client.call({ account, to, data, value: value || undefined });
  if (asset.kind === "erc20" && result.data && result.data !== "0x" &&
      !decodeFunctionResult({ abi: erc20Abi, functionName: "transfer", data: result.data })) {
    throw new Error("The token returned false from transfer.");
  }
}
