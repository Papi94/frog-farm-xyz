import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import snapshot from "../../../../../schemas/farmhands/settings-snapshot.json";
import { hireCadenceIssue, readFarmhandSettings, sanitizeFarmhandNotes, TRENCH_DIGGER_DEFAULTS, type SettingsPermitContext } from "./validation";

const root = new URL("../../../../../", import.meta.url);
const families = ["trench-digger", "balancer", "weathervane"] as const;

function fixtureFiles(name: typeof families[number], group: "valid" | "invalid" | "rules") {
  const dir = new URL(`schemas/examples/farmhands/${name}.v1/${group}/`, root);
  return readdirSync(dir).filter((file) => file.endsWith(".json")).sort()
    .map((file) => ({ file, json: JSON.parse(readFileSync(new URL(file, dir), "utf8")) as unknown }));
}

it("keeps every shared settings file byte-identical to the committed upstream blob", () => {
  for (const { path, gitBlob } of snapshot.blobs) {
    const bytes = readFileSync(new URL(path, root));
    expect(createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"), path).toBe(gitBlob);
  }
});

it("keeps the committed TS generated from the shared schemas", () => {
  execFileSync(process.execPath, ["apps/web/scripts/generate-hire-validators.mjs", "--check"], { cwd: root });
});

for (const family of families) {
  describe(`shared ${family} fixtures`, () => {
    for (const fixture of fixtureFiles(family, "valid")) {
      it(`accepts valid/${fixture.file}`, () => expect(readFarmhandSettings(fixture.json)).toMatchObject({ ok: true }));
    }
    for (const fixture of fixtureFiles(family, "invalid")) {
      it(`rejects invalid/${fixture.file}`, () => {
        const result = readFarmhandSettings(fixture.json);
        expect(result).toMatchObject({ ok: false, issues: [{ code: "schema-invalid" }] });
      });
    }
    for (const fixture of fixtureFiles(family, "rules")) {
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
  const input = fixtureFiles("trench-digger", "valid")[0].json as Record<string, unknown>;
  for (const cooldownHours of [5, 7]) {
    const result = readFarmhandSettings({ ...input, cooldownHours });
    expect(result.ok && hireCadenceIssue(result.settings)?.code).toBe("cadence-alignment");
  }
  const result = readFarmhandSettings({ ...input, cooldownHours: 12 });
  expect(result.ok && hireCadenceIssue(result.settings)).toBeUndefined();
  expect(sanitizeFarmhandNotes("  \u202e" + "🐸".repeat(290) + "\r\n")).toBe("🐸".repeat(280));
});


it("rejects a trailing newline on a lowercase locator or public note", () => {
  const fixture = fixtureFiles("weathervane", "valid")[0].json as Record<string, unknown>;
  expect(readFarmhandSettings({ ...fixture, stable: `${fixture.stable}\n` })).toMatchObject({ ok: false });
  expect(readFarmhandSettings({ ...fixture, notes: "owner note\n" })).toMatchObject({ ok: false });
});


it("exposes News Gate on by default and preserves existing Trench Digger settings", () => {
  const settings = fixtureFiles("trench-digger", "valid")[0].json as Record<string, unknown>;
  expect(TRENCH_DIGGER_DEFAULTS.newsGate).toBe("on");
  expect(readFarmhandSettings(settings)).toEqual({ ok: true, settings });
  for (const newsGate of ["on", "off"]) {
    expect(readFarmhandSettings({ ...settings, newsGate })).toMatchObject({ ok: true, settings: { newsGate } });
  }
  expect(readFarmhandSettings({ ...settings, newsGate: "maybe" })).toMatchObject({ ok: false });
});
