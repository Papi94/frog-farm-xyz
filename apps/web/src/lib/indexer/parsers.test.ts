import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import heartbeat from "../../../../../schemas/indexer/heartbeat.v1.schema.json";
import summary from "../../../../../schemas/indexer/summary.v1.schema.json";
import activity from "../../../../../schemas/indexer/activity.v1.schema.json";
import history from "../../../../../schemas/indexer/history.v1.schema.json";
import proposals from "../../../../../schemas/indexer/proposals.v1.schema.json";
import sampleActivity from "../../../../../schemas/examples/indexer/activity.v1/valid/every-kind.json";
import sampleHeartbeat from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/live-plan.json";
import sampleSummary from "../../../../../schemas/examples/indexer/summary.v1/valid/trench-digger-take-profit.json";
import pendingGasSummary from "../../../../../schemas/examples/indexer/summary.v1/valid/finished-took-profit.json";
import sampleHistory from "../../../../../schemas/examples/indexer/history.v1/valid/seven-days.json";
import sampleProposalsAll from "../../../../../schemas/examples/indexer/proposals.v1/valid/every-status.json";
import sampleProposalsPending from "../../../../../schemas/examples/indexer/proposals.v1/valid/pending.json";
import { parseActivity } from "./activity";
import { checkedResponse, type VaultScope } from "./client";
import { parseHeartbeat } from "./heartbeat";
import { historyParser } from "./history";
import { proposalsParser } from "./proposals";
import { parseVaultSummary } from "./summary";

const root = new URL("../../../../../", import.meta.url);
const scope = { chainId: sampleHeartbeat.chainId, vault: sampleHeartbeat.vault } as VaultScope;
const proposalsScope = { chainId: sampleProposalsAll.chainId, vault: sampleProposalsAll.vault } as VaultScope;
const differentVault = { ...scope, vault: "0x4444444444444444444444444444444444444444" } as const;

for (const [endpoint, schema] of Object.entries({ heartbeat, summary, activity, history, proposals })) {
  for (const fixtureType of ["valid", "invalid"] as const) {
    const directory = new URL(`schemas/examples/indexer/${endpoint}.v1/${fixtureType}/`, root);
    for (const file of readdirSync(directory).filter((file) => file.endsWith(".json"))) {
      it(`${endpoint} ${fixtureType}/${file}`, () => {
        const data: unknown = JSON.parse(readFileSync(new URL(file, directory), "utf8"));
        const parse = () => endpoint === "summary" ? parseVaultSummary(data, data as VaultScope) : checkedResponse(schema, data);
        if (fixtureType === "valid") expect(parse()).toEqual(data);
        else expect(parse).toThrow("The indexer returned invalid data");
      });
    }
  }
}

it("checks the generated wire types against the frozen schemas", () => {
  execFileSync(process.execPath, ["apps/web/scripts/generate-indexer-types.mjs", "--check"], { cwd: root });
});

it("preserves exact B9 gas amounts and accepts summaries published before B9", () => {
  const beforeB9 = parseVaultSummary(structuredClone(sampleSummary), scope);
  const book = beforeB9.plan!.assets[0].book!;
  expect(book.gasPaidByPlatform).toEqual({ symbol: "HBAR", decimals: 18, amountRaw: "1215608550000000000", reason: null });
  delete book.gasPaidByPlatform;
  expect(parseVaultSummary(beforeB9, scope).plan!.assets[0].book).not.toHaveProperty("gasPaidByPlatform");
});

it.each(["gas-pending", "gas-unavailable", "gas-shared-tx"] as const)("preserves a null amount with reason %s", (reason) => {
  const payload = structuredClone(pendingGasSummary);
  payload.plan.assets[0].book.gasPaidByPlatform.reason = reason;
  const actual = parseVaultSummary(payload, payload as VaultScope).plan!.assets[0].book!.gasPaidByPlatform;
  expect(actual).toEqual({ symbol: "HBAR", decimals: 18, amountRaw: null, reason });
});

it.each([
  [parseHeartbeat, sampleHeartbeat], [parseVaultSummary, sampleSummary], [historyParser("7d"), sampleHistory],
] as const)("binds each scoped payload to the chain and vault", (parse, data) => {
  expect(parse(data, scope)).toEqual(data);
  expect(() => parse(data, differentVault)).toThrow("different vault");
  expect(() => parse(data, { ...scope, chainId: 84532 })).toThrow("different chain");
});

it("checks activity page scope and the independently scoped reports it embeds", () => {
  expect(parseActivity(sampleActivity, scope)).toEqual(sampleActivity);
  expect(() => parseActivity(sampleActivity, differentVault)).toThrow("different vault");
  expect(() => parseActivity(sampleActivity, { ...scope, chainId: 84532 })).toThrow("different chain");
  expect(() => parseActivity({ ...sampleActivity, vault: differentVault.vault }, differentVault)).toThrow("different vault");
  expect(() => parseActivity({ ...sampleActivity, chainId: 84532 }, { ...scope, chainId: 84532 })).toThrow("different chain");
});

it("validates requested history range and rejects rounded JSON integers", () => {
  expect(() => historyParser("24h")(sampleHistory, scope)).toThrow("different history range");
  expect(() => parseVaultSummary({ ...sampleSummary, asOf: { ...sampleSummary.asOf, block: Number.MAX_SAFE_INTEGER + 1 } }, scope))
    .toThrow("$.asOf.block");
});

it("binds proposals pages to chain, vault, and status filter", () => {
  expect(proposalsParser("all")(sampleProposalsAll, proposalsScope)).toEqual(sampleProposalsAll);
  expect(proposalsParser("pending")(sampleProposalsPending, proposalsScope)).toEqual(sampleProposalsPending);
  expect(() => proposalsParser("pending")(sampleProposalsAll, proposalsScope)).toThrow("different status filter");
  expect(() => proposalsParser("all")(sampleProposalsAll, { ...proposalsScope, vault: differentVault.vault })).toThrow("different vault");
  expect(() => proposalsParser("all")(sampleProposalsAll, { ...proposalsScope, chainId: 84532 })).toThrow("different chain");
});
