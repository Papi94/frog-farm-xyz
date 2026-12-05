import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import snapshot from "../../../../../schemas/farmhands/settings-snapshot.json";
import {
  DEFAULT_MAX_SLIPPAGE_BPS, effectiveMaxSlippageBps, hireCadenceIssue, MAX_SLIPPAGE_BPS, readFarmhandSettings, sanitizeFarmhandNotes,
  settingsBasket, settingsForNewHire, TRENCH_DIGGER_DEFAULTS, withMaxSlippageBps, type FarmhandSettings, type SettingsPermitContext,
} from "./validation";

const root = new URL("../../../../../", import.meta.url);
const families = ["trench-digger", "balancer", "weathervane"] as const;
const fixtureVersions = [...families.map((family) => `${family}.v1`), "trench-digger.v2", "weathervane.v3"];

function jsonFilesIn(dir: URL) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((file) => file.endsWith(".json")).sort()
    .map((file) => ({ file, json: JSON.parse(readFileSync(new URL(file, dir), "utf8")) as unknown }));
}

function fixtureFiles(version: string, group: "valid" | "invalid" | "rules") {
  return jsonFilesIn(new URL(`schemas/examples/farmhands/${version}/${group}/`, root));
}

it("keeps every shared settings file byte-identical to the committed upstream blob", () => {
  for (const { path, gitBlob } of snapshot.blobs) {
    const bytes = readFileSync(new URL(path, root));
    expect(createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"), path).toBe(gitBlob);
  }
});

it.each(["trench-digger.v2", "weathervane.v3"])("uses exactly the %s schema embedded by Go", (id) => {
  expect(readFileSync(new URL(`schemas/farmhands/${id}.schema.json`, root)))
    .toEqual(readFileSync(new URL(`backend/internal/settings/schemas/${id}.schema.json`, root)));
});

it("keeps the committed TS generated from the shared schemas", () => {
  execFileSync(process.execPath, ["apps/web/scripts/generate-hire-validators.mjs", "--check"], { cwd: root });
});

for (const version of fixtureVersions) {
  describe(`shared ${version} fixtures`, () => {
    for (const fixture of fixtureFiles(version, "valid")) {
      it(`accepts valid/${fixture.file}`, () => expect(readFarmhandSettings(fixture.json)).toMatchObject({ ok: true }));
    }
    for (const fixture of fixtureFiles(version, "invalid")) {
      it(`rejects invalid/${fixture.file}`, () => {
        const result = readFarmhandSettings(fixture.json);
        expect(result).toMatchObject({ ok: false, issues: [{ code: "schema-invalid" }] });
      });
    }
    for (const fixture of fixtureFiles(version, "rules")) {
      it(`matches rules/${fixture.file}`, () => {
        const { settings, permit, expect: expected } = fixture.json as {
          settings: unknown; permit?: SettingsPermitContext; expect: { code: string; path: string }[];
        };
        const result = readFarmhandSettings(settings, { permit });
        expect(result.ok ? [] : result.issues.map(({ code, path }) => ({ code, path }))).toEqual(expected);
      });
    }
  });
}

it("keeps the hire cadence aligned while preserving schema parity and sanitises public notes by Unicode character", () => {
  const input = fixtureFiles("trench-digger.v1", "valid")[0].json as Record<string, unknown>;
  for (const cooldownHours of [5, 7]) {
    const result = readFarmhandSettings({ ...input, cooldownHours });
    expect(result.ok && hireCadenceIssue(result.settings)?.code).toBe("cadence-alignment");
  }
  const result = readFarmhandSettings({ ...input, cooldownHours: 12 });
  expect(result.ok && hireCadenceIssue(result.settings)).toBeUndefined();
  expect(sanitizeFarmhandNotes("  \u202e" + "🐸".repeat(290) + "\r\n")).toBe("🐸".repeat(280));
});


it("rejects a trailing newline on a lowercase locator or public note", () => {
  const fixture = fixtureFiles("weathervane.v1", "valid")[0].json as Record<string, unknown>;
  expect(readFarmhandSettings({ ...fixture, stable: `${fixture.stable}\n` })).toMatchObject({ ok: false });
  expect(readFarmhandSettings({ ...fixture, notes: "owner note\n" })).toMatchObject({ ok: false });
});

it("exposes News Gate on by default and preserves existing Trench Digger settings", () => {
  const settings = fixtureFiles("trench-digger.v1", "valid")[0].json as Record<string, unknown>;
  expect(TRENCH_DIGGER_DEFAULTS.newsGate).toBe("on");
  expect(readFarmhandSettings(settings)).toEqual({ ok: true, settings });
  for (const newsGate of ["on", "off"]) {
    expect(readFarmhandSettings({ ...settings, newsGate })).toMatchObject({ ok: true, settings: { newsGate } });
  }
  expect(readFarmhandSettings({ ...settings, newsGate: "maybe" })).toMatchObject({ ok: false });
});

describe("weathervane.v2 and trench-digger newsGate parity fixtures", () => {
  const wv2Dirs = [
    new URL("backend/farmhands/weathervane/testdata/", root),
    new URL("schemas/examples/farmhands/weathervane.v2/", root),
  ];
  for (const base of wv2Dirs) {
    if (!existsSync(base)) continue;
    for (const fixture of jsonFilesIn(new URL("valid/", base))) {
      it(`accepts weathervane.v2 valid/${fixture.file}`, () => {
        const result = readFarmhandSettings(fixture.json);
        expect(result).toMatchObject({ ok: true });
        if (result.ok) {
          expect(settingsBasket(result.settings, 6)).toEqual([
            { token: (fixture.json as { asset: string }).asset, weight: (fixture.json as { riskOnSharePct: number }).riskOnSharePct, sides: ["buy", "sell"] },
          ]);
        }
      });
    }
    for (const fixture of jsonFilesIn(new URL("invalid/", base))) {
      it(`rejects weathervane.v2 invalid/${fixture.file}`, () => {
        expect(readFarmhandSettings(fixture.json)).toMatchObject({ ok: false, issues: [{ code: "schema-invalid" }] });
      });
    }
    for (const fixture of jsonFilesIn(new URL("rules/", base))) {
      it(`matches weathervane.v2 rules/${fixture.file}`, () => {
        const raw = fixture.json as Record<string, unknown>;
        if ("settings" in raw && "expect" in raw) {
          const { settings, permit, expect: expected } = raw as {
            settings: unknown; permit?: SettingsPermitContext; expect: { code: string; path: string }[];
          };
          const result = readFarmhandSettings(settings, { permit });
          expect(result.ok ? [] : result.issues.map(({ code, path }) => ({ code, path }))).toEqual(expected);
        } else {
          expect(readFarmhandSettings(raw)).toMatchObject({ ok: false, issues: [{ code: "asset-is-stable", path: "/asset" }] });
        }
      });
    }
  }

  const tdDir = new URL("backend/farmhands/trenchdigger/testdata/", root);
  for (const fixture of jsonFilesIn(new URL("valid/", tdDir))) {
    it(`accepts trench-digger backend valid/${fixture.file}`, () => {
      expect(readFarmhandSettings(fixture.json)).toMatchObject({ ok: true });
    });
  }
  for (const fixture of jsonFilesIn(new URL("invalid/", tdDir))) {
    it(`rejects trench-digger backend invalid/${fixture.file}`, () => {
      expect(readFarmhandSettings(fixture.json)).toMatchObject({ ok: false, issues: [{ code: "schema-invalid" }] });
    });
  }
});

describe("price check optional", () => {
  const fixture = JSON.parse(readFileSync(new URL("schemas/examples/farmhands/trench-digger.v2/rules/token-oracle-disabled.json", root), "utf8")) as {
    settings: FarmhandSettings; permit: SettingsPermitContext;
  };
  const zero = "0x0000000000000000000000000000000000000000";
  const withAsset = (patch: Partial<SettingsPermitContext["tokens"] extends readonly (infer T)[] | undefined ? T : never>) => ({
    ...fixture.permit,
    tokens: fixture.permit.tokens!.map((token, i) => (i === 1 ? { ...token, ...patch } : token)) as SettingsPermitContext["tokens"],
  });
  const codes = (permit: SettingsPermitContext) => {
    const result = readFarmhandSettings(fixture.settings, { permit });
    return result.ok ? [] : result.issues.map(({ code, path }) => ({ code, path }));
  };

  it("oracle on: keeps the spread, staleness, and feed rules", () => {
    expect(codes(withAsset({ oracleCheckDisabled: false }))).toEqual([]);
    expect(codes(withAsset({ oracleCheckDisabled: false, maxSpreadBps: 150 }))).toEqual([{ code: "spread-above-default", path: "/assets/0" }]);
    expect(codes(withAsset({ oracleCheckDisabled: false, feed: zero }))).toEqual([{ code: "oracle-check-disabled", path: "/assets/0" }]);
  });

  it("oracle off with a feed: accepted, and a stale feed or wide spread does not block", () => {
    expect(codes(withAsset({ oracleCheckDisabled: true }))).toEqual([]);
    expect(codes(withAsset({ oracleCheckDisabled: true, maxSpreadBps: 2500, feedUpdatedAt: 1, feedAnswer: "0" }))).toEqual([]);
  });

  it("oracle off without a feed: accepted", () => {
    expect(codes(withAsset({ oracleCheckDisabled: true, feed: zero, maxSpreadBps: 0, maxStaleness: 0 }))).toEqual([]);
  });

  it("bounds maxSlippageBps to whole numbers from 1 to 500 and never clamps", () => {
    const base = fixture.settings;
    expect(DEFAULT_MAX_SLIPPAGE_BPS).toBe(50);
    expect(MAX_SLIPPAGE_BPS).toBe(500);
    expect(effectiveMaxSlippageBps(base)).toBe(50);
    for (const bps of [1, 50, 500]) {
      const next = withMaxSlippageBps(base, bps);
      expect(readFarmhandSettings(next)).toMatchObject({ ok: true, settings: { maxSlippageBps: bps } });
      expect(effectiveMaxSlippageBps(next)).toBe(bps);
    }
    for (const bps of [0, 501, 50.5, -1]) {
      const next = withMaxSlippageBps(base, bps);
      expect((next as { maxSlippageBps?: number }).maxSlippageBps).toBe(bps);
      expect(readFarmhandSettings(next)).toMatchObject({ ok: false, issues: [{ code: "schema-invalid", path: "/maxSlippageBps" }] });
    }
    expect(readFarmhandSettings({ ...base, maxSlippageBps: "50" })).toMatchObject({ ok: false, issues: [{ code: "schema-invalid" }] });
    expect("maxSlippageBps" in withMaxSlippageBps(withMaxSlippageBps(base, 120), undefined)).toBe(false);
  });

  it("weathervane.v1 has no slippage setting", () => {
    const v1 = fixtureFiles("weathervane.v1", "valid")[0].json as FarmhandSettings;
    expect(effectiveMaxSlippageBps(v1)).toBe(DEFAULT_MAX_SLIPPAGE_BPS);
    expect(() => withMaxSlippageBps(v1, 100)).toThrow();
    expect(readFarmhandSettings({ ...v1, maxSlippageBps: 100 })).toMatchObject({ ok: false, issues: [{ code: "schema-invalid" }] });
  });

  it("upgrades weathervane.v2 to weathervane.v3 on new hires and preserves v3 exitBeforeExpiry", () => {
    const v2 = fixtureFiles("weathervane.v2", "valid")[0].json as FarmhandSettings;
    const upgraded = settingsForNewHire(v2);
    expect(upgraded).toMatchObject({ farmhand: "weathervane", schemaVersion: "3" });
    expect("exitBeforeExpiry" in upgraded).toBe(false);
    expect(readFarmhandSettings(upgraded)).toMatchObject({ ok: true });

    const v3Exit = fixtureFiles("weathervane.v3", "valid").find((f) => f.file === "exit-before-expiry.json")!.json as FarmhandSettings;
    const kept = settingsForNewHire(v3Exit);
    expect(kept).toMatchObject({ farmhand: "weathervane", schemaVersion: "3", exitBeforeExpiry: true });
    expect(readFarmhandSettings(kept)).toMatchObject({ ok: true });
  });
});
