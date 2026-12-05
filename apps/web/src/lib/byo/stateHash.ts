import { readGrantAuthority } from "../vaultSafety";
import { concatHex, encodeAbiParameters, getAbiItem, keccak256, stringToHex, type Address, type ContractFunctionReturnType, type Hex, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import type { ProposalPayload } from "./bundle";

const getGrant = getAbiItem({ abi: frogVaultAbi, name: "getGrant" });
const getToken = getAbiItem({ abi: frogVaultAbi, name: "getToken" });
const isAdapterEnabled = getAbiItem({ abi: frogVaultAbi, name: "isAdapterEnabled" });
const stateTag = keccak256(stringToHex("frogfarm.byo.state.v1"));
const uint = (value: bigint) => encodeAbiParameters([{ type: "uint256" }], [value]);
const addr = (value: Address) => encodeAbiParameters([{ type: "address" }], [value]);

export type GrantState = ContractFunctionReturnType<typeof frogVaultAbi, "view", "getGrant"> & { grantId: bigint; invalidated?: boolean };
export type TokenState = ContractFunctionReturnType<typeof frogVaultAbi, "view", "getToken"> & { token: Address };
export type AdapterState = { adapter: Address; enabled: boolean };
export type ProposalState = { grants: GrantState[]; tokens: TokenState[]; adapters: AdapterState[] };

export function stateInputs(payload: ProposalPayload) {
  const grantIds = payload.kind === "permit.revoke" ? payload.grantIds
    : payload.kind === "permit.change" ? payload.replaceGrantIds : [];
  if (payload.kind === "permit.revoke") return { grantIds, tokens: [], adapters: [] };
  const { tokenIn, tokenOut, adapter } = payload.grant;
  return { grantIds, tokens: [tokenIn, tokenOut], adapters: [adapter] };
}

export function statePreimage({ grants, tokens, adapters }: ProposalState): Hex {
  return concatHex([
    stateTag, uint(BigInt(grants.length)), uint(BigInt(tokens.length)), uint(BigInt(adapters.length)),
    ...grants.flatMap((grant) => [uint(grant.grantId), encodeAbiParameters(getGrant.outputs, [grant])]),
    ...tokens.flatMap((token) => [addr(token.token), encodeAbiParameters(getToken.outputs, [token])]),
    ...adapters.flatMap(({ adapter, enabled }) => [addr(adapter), encodeAbiParameters(isAdapterEnabled.outputs, [enabled])]),
  ]);
}

export const stateHash = (state: ProposalState) => keccak256(statePreimage(state));

export async function readGrantState(
  client: Pick<PublicClient, "readContract">, address: Address, blockNumber: bigint, grantId: bigint,
): Promise<GrantState> {
  const grant = await readGrantAuthority(client, address, grantId, blockNumber);
  // The proposal spec hashes the raw getGrant tuple, while liveness also uses the separate finality view.
  return { ...grant, grantId, revoked: grant.revoked && !grant.invalidated };
}

/** Read every field at one block and retain the signed order of IDs and addresses. */
export async function readProposalState(
  client: Pick<PublicClient, "readContract">, address: Address, payload: ProposalPayload, blockNumber: bigint,
): Promise<ProposalState> {
  const { grantIds, tokens, adapters } = stateInputs(payload);
  const [grantStates, tokenStates, adapterStates] = await Promise.all([
    Promise.all(grantIds.map((id) => readGrantState(client, address, blockNumber, id))),
    Promise.all(tokens.map(async (token) => ({
      token, ...await client.readContract({ address, abi: [getToken], functionName: "getToken", args: [token], blockNumber }),
    }))),
    Promise.all(adapters.map(async (adapter) => ({
      adapter, enabled: await client.readContract({ address, abi: [isAdapterEnabled], functionName: "isAdapterEnabled", args: [adapter], blockNumber }),
    }))),
  ]);
  return { grants: grantStates, tokens: tokenStates, adapters: adapterStates };
}
