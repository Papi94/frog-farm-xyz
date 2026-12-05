import { readdirSync, readFileSync } from "node:fs";
import { concatHex, keccak256, type Address, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import { getChainConfig } from "@/config/chains";
import { parseIndexedAdapters, readEnabledAdapters } from "./enabledAdapters";

const examples = new URL("../../../../schemas/examples/indexer/adapters.v1/", import.meta.url);
const config = getChainConfig(84532)!;

describe("indexer adapters view", () => {
  for (const status of ["valid", "invalid"] as const) {
    for (const file of readdirSync(new URL(status + "/", examples))) {
      it(`${status} ${file}`, () => {
        const page = JSON.parse(readFileSync(new URL(`${status}/${file}`, examples), "utf8")) as { chainId: number; vault: Address };
        const parse = () => parseIndexedAdapters(page, { chainId: page.chainId, vault: page.vault });
        if (status === "valid") expect(Array.isArray(parse())).toBe(true);
        else expect(parse).toThrow();
      });
    }
  }

  it("keeps the adapter-changed flag and rejects another vault's list", () => {
    const page = JSON.parse(readFileSync(new URL("valid/every-status.json", examples), "utf8")) as { chainId: number; vault: Address };
    const items = parseIndexedAdapters(page, { chainId: page.chainId, vault: page.vault });
    expect(items.some((item) => item.status === "adapter-changed")).toBe(true);
    expect(() => parseIndexedAdapters(page, { chainId: page.chainId, vault: "0x0000000000000000000000000000000000000001" })).toThrow();
  });
});

describe("readEnabledAdapters", () => {
  const VAULT = "0x00000000000000000000000000000000000ba017" as Address;
  const AGENT = "0x00000000000000000000000000000000000ada97" as Address;
  const OFF = "0x00000000000000000000000000000000000ada98" as Address;
  const CODE = concatHex(["0x6080", "0x00"]) as Hex;

  function client(enabled: Set<string>) {
    return {
      getBlockNumber: vi.fn(async () => 1_000n),
      getLogs: vi.fn(async () => [
        { removed: false, address: VAULT, args: { adapter: AGENT, enabled: true }, blockNumber: 900n, transactionHash: `0x${"11".repeat(32)}` },
        { removed: false, address: VAULT, args: { adapter: OFF, enabled: false }, blockNumber: 950n, transactionHash: `0x${"22".repeat(32)}` },
      ]),
      readContract: vi.fn(async ({ args }: { args: [Address] }) => enabled.has(args[0].toLowerCase())),
      getCode: vi.fn(async () => CODE),
    };
  }

  it("confirms every candidate on-chain and drops adapters that are off", async () => {
    const result = await readEnabledAdapters(client(new Set([AGENT])) as never, config, VAULT, { originBlock: 800n });
    expect(result.adapters.map((a) => a.address)).toEqual([AGENT]);
    expect(result.adapters[0]).toMatchObject({ liveCodehash: keccak256(CODE), inManifest: false, configured: false, lastSet: { blockNumber: 900n } });
    expect(result.adapters[0]!.watch).toBeUndefined();
    expect(result.partial).toBe(false);
  });

  it("never lets the indexer mark an adapter enabled, but carries its flag", async () => {
    const indexed = [{ adapter: OFF, enabled: true, status: "adapter-changed" as const }];
    const none = await readEnabledAdapters(client(new Set()) as never, config, VAULT, { originBlock: 800n, indexed });
    expect(none.adapters).toEqual([]);
    const flagged = await readEnabledAdapters(client(new Set([OFF])) as never, config, VAULT, { originBlock: 800n, indexed });
    expect(flagged.adapters[0]).toMatchObject({ address: OFF, watch: "adapter-changed" });
  });

  it("reports a partial scan when the history is older than the scan window and the indexer is silent", async () => {
    const result = await readEnabledAdapters(client(new Set([AGENT])) as never, { ...config, maxScanBlocks: 100n }, VAULT, { originBlock: 10n });
    expect(result.partial).toBe(true);
  });
});
