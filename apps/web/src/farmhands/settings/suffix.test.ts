import { concatHex, numberToHex, toHex, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { canonicalizeJson } from "./jcs";
import { decodeSettingsSuffix, encodeSettingsSuffix, MAX_SETTINGS_BYTES, SETTINGS_SUFFIX_MAGIC } from "./suffix";

function wire(text: string): Hex {
  const payload = new TextEncoder().encode(text);
  return concatHex([SETTINGS_SUFFIX_MAGIC, numberToHex(payload.length, { size: 4 }), toHex(payload)]);
}

describe("RFC 8785 canonical JSON", () => {
  it("sorts recursive properties by UTF-16 and preserves array order", () => {
    expect(canonicalizeJson({ "\uE000": 0, "🐸": 1, "2": 2, _: [{ y: 1, a: 2 }, null], "10": 3 }))
      .toBe('{"10":3,"2":2,"_":[{"a":2,"y":1},null],"🐸":1,"\uE000":0}');
  });

  it("uses ECMAScript number and string serialization and preserves Unicode without normalization", () => {
    expect(canonicalizeJson([1e30, 0.002, 1e-27, -0, 4.50, "\u000F\n/\"\\", "e\u0301", "\u00e9"]))
      .toBe('[1e+30,0.002,1e-27,0,4.5,"\\u000f\\n/\\\"\\\\","é","é"]');
  });

  it("rejects values outside plain JSON and invalid Unicode", () => {
    const sparse = Array<unknown>(2);
    sparse[1] = 1;
    const withGetter = Object.defineProperty({}, "secret", {
      enumerable: true,
      get() { throw new Error("getter ran"); },
    });

    for (const input of [undefined, NaN, Infinity, -Infinity, 1n, new Date(0), new Map(), { a: undefined }, sparse]) {
      expect(() => canonicalizeJson(input)).toThrow();
    }
    expect(() => canonicalizeJson({ ["\uD800"]: 1 })).toThrow(/lone surrogate/);
    expect(() => canonicalizeJson(["\uDC00"])).toThrow(/lone surrogate/);
    expect(() => canonicalizeJson(withGetter)).toThrow(/data properties/);
    expect(() => canonicalizeJson({ [Symbol("private")]: 1 })).toThrow(/property names/);
    expect(() => canonicalizeJson(Object.setPrototypeOf([1], {}))).toThrow(/plain arrays/);
  });

  it("rejects cycles and permits shared noncyclic references", () => {
    const cycle: Record<string, unknown> = {};
    cycle.ref = cycle;
    expect(() => canonicalizeJson(cycle)).toThrow(/circular/);
    const record = { z: 1 };
    expect(canonicalizeJson([record, record])).toBe('[{"z":1},{"z":1}]');
  });
});

describe("FFS1 suffix", () => {
  it("counts UTF-8 bytes and hashes the payload without the header", () => {
    const input = { z: false, emoji: "🐸", a: 1 };
    const encoded = encodeSettingsSuffix(input);
    expect(encoded).toEqual({
      canonicalJson: '{"a":1,"emoji":"🐸","z":false}',
      dataSuffix: "0x46465331000000207b2261223a312c22656d6f6a69223a22f09f90b8222c227a223a66616c73657d",
      settingsHash: "0xbefeaffc68c61c27132be46505a1ccb593b6022db20fd717ed6d57b1f67549f1",
    });
    expect(decodeSettingsSuffix(encoded.dataSuffix)).toEqual({ ...encoded, value: input });
  });

  it("rejects truncated, trailing, malformed, or noncanonical bytes", () => {
    const valid = wire('{"a":1}');
    for (const input of ["0x", "0x464653310000000gg", `${valid}\n`, valid.slice(0, -1)]) {
      expect(() => decodeSettingsSuffix(input as Hex)).toThrow(/invalid farmhand settings suffix/i);
    }
    expect(() => decodeSettingsSuffix(`0x46465332${valid.slice(10)}`)).toThrow(/marker/);
    expect(() => decodeSettingsSuffix(`${valid}00`)).toThrow(/length/);
    expect(() => decodeSettingsSuffix(`0x4646533107000000${valid.slice(18)}`)).toThrow(/size limit/);
    expect(() => decodeSettingsSuffix("0x464653310000000422c0af22")).toThrow();
    expect(() => decodeSettingsSuffix(wire('\uFEFF{"a":1}'))).toThrow();
    expect(() => decodeSettingsSuffix(wire('{"a":1,"\\u0061":2}'))).toThrow(/duplicate/i);
    expect(() => decodeSettingsSuffix(wire('{"b":2,"a":1}'))).toThrow(/canonical/);
    expect(() => decodeSettingsSuffix(wire('{"a":1.0}'))).toThrow(/canonical/);
  });

  it("bounds the payload size for both encoding and decoding", () => {
    const maximum = "a".repeat(MAX_SETTINGS_BYTES - 2);
    expect(decodeSettingsSuffix(encodeSettingsSuffix(maximum).dataSuffix).value).toBe(maximum);
    expect(() => encodeSettingsSuffix(maximum + "a")).toThrow(/size limit/);
    expect(() => decodeSettingsSuffix(wire(JSON.stringify(maximum + "a")))).toThrow(/size limit/);
  });
});
