import { encodeFunctionData, type Address } from "viem";
import { frogVaultFactoryAbi } from "@/abi";

export function createVaultRequest(factory: Address, owner: Address) {
  return {
    to: factory,
    account: owner,
    data: encodeFunctionData({ abi: frogVaultFactoryAbi, functionName: "createVault", args: [owner] }),
  };
}
