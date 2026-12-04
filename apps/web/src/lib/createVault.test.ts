import { decodeFunctionData } from "viem";
import { expect, it } from "vitest";
import { frogVaultFactoryAbi } from "@/abi";
import { createVaultRequest } from "./createVault";

it("previews the same createVault(owner) calldata and factory used for signing", () => {
  const owner = "0x1111111111111111111111111111111111111111";
  const factory = "0x2222222222222222222222222222222222222222";
  const request = createVaultRequest(factory, owner);
  expect(request.to).toBe(factory);
  expect(request.account).toBe(owner);
  expect(request.data).toBe(`0xb4bd6f46${owner.slice(2).padStart(64, "0")}`);
  expect(decodeFunctionData({ abi: frogVaultFactoryAbi, data: request.data })).toEqual({ functionName: "createVault", args: [owner] });
});
