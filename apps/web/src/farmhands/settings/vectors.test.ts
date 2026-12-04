import { readFileSync } from "node:fs";
import { hexToBytes, type Hex } from "viem";
import { expect, it } from "vitest";
import vectors from "../../../../../schemas/farmhands/vectors.json";
import { canonicalSettingsBytes, decodeSettingsSuffix, encodeSettingsSuffix, MAX_SETTINGS_BYTES, SETTINGS_SUFFIX_MAGIC } from "./suffix";
import { decodeSettingsCalldata } from "./transaction";
import { readFarmhandSettings } from "./validation";

const schemas = new URL("../../../../../schemas/", import.meta.url);

it("matches the shared FFS1 header and size limit", () => {
  expect(SETTINGS_SUFFIX_MAGIC).toBe(vectors.magicHex);
  expect(MAX_SETTINGS_BYTES).toBe(vectors.maxSettingsBytes);
});

it.each(vectors.jcs)("matches canonical JSON vector $name", (vector) => {
  const decode = () => canonicalSettingsBytes(hexToBytes(vector.inputHex as Hex));
  if (vector.error) expect(decode).toThrow(expect.objectContaining({ code: vector.error }));
  else expect(decode().canonicalJson).toBe(vector.canonical);
});

it.each(vectors.settings)("encodes fixture $name byte for byte", (vector) => {
  const json: unknown = JSON.parse(readFileSync(new URL(vector.fixture, schemas), "utf8"));
  expect(encodeSettingsSuffix(json)).toEqual({
    canonicalJson: vector.canonical, dataSuffix: vector.suffixHex, settingsHash: vector.settingsHash,
  });
});

type ProtocolVector = { error?: string; canonical?: string; settingsHash?: string; issues?: { code: string; path: string }[] };

function check(decode: () => ReturnType<typeof decodeSettingsSuffix>, result: ProtocolVector) {
  if (result.error) {
    expect(decode).toThrow(expect.objectContaining({ code: result.error }));
    return;
  }
  const { settingsHash, canonicalJson, value } = decode();
  expect(settingsHash).toBe(result.settingsHash);
  expect(canonicalJson).toBe(result.canonical);
  const validated = readFarmhandSettings(value);
  expect(validated.ok ? [] : validated.issues.map(({ code, path }) => ({ code, path }))).toEqual(result.issues ?? []);
}

it.each(vectors.suffix)("decodes suffix vector $name", (vector) => {
  check(() => decodeSettingsSuffix(vector.suffixHex as Hex), vector.result);
});

it.each(vectors.calldata)("decodes calldata vector $name", (vector) => {
  check(() => {
    const decoded = decodeSettingsCalldata(vector.calldataHex as Hex);
    expect(decoded.callLength).toBe(vector.callLength);
    return decoded;
  }, vector.result);
});
