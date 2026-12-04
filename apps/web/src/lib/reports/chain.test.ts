import { expect, it, vi } from "vitest";
import { zeroAddress, type PublicClient } from "viem";
import { baseConfig } from "@/config/chains";
import { readGrantEvidence } from "./chain";

const vault = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const operator = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const signal = new AbortController().signal;

it("takes the operator from the selected vault's getGrant read", async () => {
  const readContract = vi.fn().mockResolvedValue({ operator, revoked: false });
  const client = { readContract } as unknown as PublicClient;
  await expect(readGrantEvidence(client, baseConfig, vault, 2n, [], signal))
    .resolves.toEqual({ operator, vault, grantId: 2n, chainId: baseConfig.id });
  expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ address: vault, functionName: "getGrant", args: [2n] }));
  readContract.mockResolvedValue({ operator: zeroAddress, revoked: false });
  await expect(readGrantEvidence(client, baseConfig, vault, 2n, [], signal)).resolves.toBeUndefined();
});

it("checks revocation against a freshly read event and its block timestamp", async () => {
  const blockHash = "0x0123";
  const readContract = vi.fn().mockResolvedValue({ operator, revoked: true });
  const getLogs = vi.fn().mockResolvedValue([{ blockHash }]);
  const getBlock = vi.fn().mockResolvedValue({ timestamp: 42n });
  const client = { readContract, getLogs, getBlock, getBlockNumber: vi.fn().mockResolvedValue(100n) } as unknown as PublicClient;
  const event = { kind: "GrantRevoked" as const, blockNumber: 23n, args: { grantId: 2n }, logIndex: 0, transactionHash: null };
  await expect(readGrantEvidence(client, baseConfig, vault, 2n, [event], signal)).resolves.toMatchObject({ revokedAt: 42n });
  expect(getLogs).toHaveBeenCalledWith(expect.objectContaining({ address: vault, args: { grantId: 2n }, fromBlock: 23n, toBlock: 23n }));
  expect(getBlock).toHaveBeenCalledWith({ blockHash });

  getLogs.mockResolvedValue([]);
  await expect(readGrantEvidence(client, { ...baseConfig, factoryDeployBlock: 1n }, vault, 2n, [event], signal))
    .resolves.toMatchObject({ revokedAt: null });
});
