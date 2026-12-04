import { bytesToHex, hexToBytes, keccak256, type Hex } from "viem";
import { strictJson } from "@/lib/reports/json";
import { canonicalizeJson } from "./jcs";

export const SETTINGS_SUFFIX_MAGIC = "0x46465331";
export const MAX_SETTINGS_BYTES = 4_096;
const magic = hexToBytes(SETTINGS_SUFFIX_MAGIC);
const HEADER_BYTES = 8;

export class SettingsCodecError extends Error {
  constructor(readonly code:
    | "calldata-malformed" | "suffix-missing" | "bad-magic" | "truncated" | "too-large"
    | "trailing-bytes" | "bad-json" | "duplicate-key" | "not-canonical", message: string) {
    super(message);
  }
}

export interface EncodedSettingsSuffix {
  canonicalJson: string;
  dataSuffix: Hex;
  settingsHash: Hex;
}

export interface DecodedSettingsSuffix extends EncodedSettingsSuffix {
  value: unknown;
}

export function canonicalSettingsBytes(bytes: Uint8Array): { value: unknown; canonicalJson: string } {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const value = strictJson(text);
    return { value, canonicalJson: canonicalizeJson(value) };
  } catch (error) {
    if (error instanceof Error && error.message === "Duplicate JSON member") {
      throw new SettingsCodecError("duplicate-key", "Farmhand settings contain a duplicate key");
    }
    throw new SettingsCodecError("bad-json", "Farmhand settings are not strict UTF-8 JSON");
  }
}

/** Build FFS1, a big-endian uint32 byte count, and RFC 8785 JSON encoded as UTF-8. */
export function encodeSettingsSuffix(value: unknown): EncodedSettingsSuffix {
  const canonicalJson = canonicalizeJson(value);
  const payload = new TextEncoder().encode(canonicalJson);
  if (payload.length > MAX_SETTINGS_BYTES) throw new SettingsCodecError("too-large", "Farmhand settings exceed the size limit");

  const bytes = new Uint8Array(HEADER_BYTES + payload.length);
  bytes.set(magic);
  new DataView(bytes.buffer).setUint32(magic.length, payload.length, false);
  bytes.set(payload, HEADER_BYTES);
  return { canonicalJson, dataSuffix: bytesToHex(bytes), settingsHash: keccak256(payload) };
}

/** Decode one complete suffix starting at FFS1. Check declared size before allocating the payload. */
export function decodeSettingsSuffix(dataSuffix: Hex): DecodedSettingsSuffix {
  if (dataSuffix.length % 2 !== 0 || !/^0x[0-9a-fA-F]*$(?![\s\S])/.test(dataSuffix)) {
    throw new SettingsCodecError("bad-magic", "Invalid Farmhand settings suffix");
  }
  if (!dataSuffix.toLowerCase().startsWith(SETTINGS_SUFFIX_MAGIC)) {
    throw new SettingsCodecError("bad-magic", "Invalid Farmhand settings suffix marker");
  }
  const payloadStart = 2 + HEADER_BYTES * 2;
  if (dataSuffix.length < payloadStart) throw new SettingsCodecError("truncated", "Missing Farmhand settings length");
  const length = Number.parseInt(dataSuffix.slice(SETTINGS_SUFFIX_MAGIC.length, payloadStart), 16);
  const actual = (dataSuffix.length - payloadStart) / 2;
  if (length > MAX_SETTINGS_BYTES) throw new SettingsCodecError("too-large", "Farmhand settings length exceeds the size limit");
  if (actual < length) throw new SettingsCodecError("truncated", "Farmhand settings are shorter than their declared length");
  if (actual > length) throw new SettingsCodecError("trailing-bytes", "Farmhand settings are longer than their declared length");
  const payload = hexToBytes(`0x${dataSuffix.slice(payloadStart)}`);
  const { value, canonicalJson } = canonicalSettingsBytes(payload);
  if (new TextDecoder().decode(payload) !== canonicalJson) {
    throw new SettingsCodecError("not-canonical", "Farmhand settings JSON is not canonical");
  }
  return { canonicalJson, value, dataSuffix: dataSuffix.toLowerCase() as Hex, settingsHash: keccak256(payload) };
}
