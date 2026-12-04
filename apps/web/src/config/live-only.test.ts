import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import vectors from "../../../../schemas/reports/vectors.json";

const source = new URL("../", import.meta.url);
const imports = /(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["']([^"']+)["']/g;
const testImport = /fixture|(?:^|\/)demo(?:\/|\.|$)|vectors\.json|\.test(?:\.|$)/i;
const devAddresses = [
  "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
  ...vectors.accounts.map(({ address }) => address.toLowerCase()),
];

it("ships no demo data, test imports or development wallet addresses in source modules", () => {
  for (const file of readdirSync(source, { recursive: true, encoding: "utf8" })) {
    if (!/\.[cm]?[jt]sx?$/.test(file) || /\.test\.[jt]sx?$/.test(file)) continue;
    const code = readFileSync(new URL(file, source), "utf8");
    for (const [, path] of code.matchAll(imports)) expect(path, file).not.toMatch(testImport);
    expect(code, file).not.toMatch(/NEXT_PUBLIC_DEMO_MODE|Clover Field|Oat Meadow|Reed Patch|South Acre|0xde30[0-9a-f]{36}/i);
    for (const address of devAddresses) expect(code.toLowerCase(), file).not.toContain(address);
  }
});
