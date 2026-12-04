const MAX_DEPTH = 32;

function serializeString(value: string): string {
  // In Unicode mode this range matches only isolated surrogates.
  if (/[\uD800-\uDFFF]/u.test(value)) throw new Error("JSON contains a lone surrogate");
  return JSON.stringify(value);
}

/** RFC 8785 canonical JSON for plain data. Use strictJson when starting from untrusted JSON text. */
export function canonicalizeJson(value: unknown): string {
  const ancestors = new Set<object>();

  function property(container: object, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(container, key);
    if (!descriptor || !("value" in descriptor)) throw new Error("JSON properties must be own data properties");
    return descriptor.value;
  }

  function serialize(value: unknown, depth: number): string {
    if (depth > MAX_DEPTH) throw new Error("JSON is nested too deeply");
    if (value === null) return "null";
    switch (typeof value) {
      case "string": return serializeString(value);
      case "boolean": return value ? "true" : "false";
      case "number":
        if (!Number.isFinite(value)) throw new Error("JSON numbers must be finite");
        return JSON.stringify(value);
      case "object": break;
      default: throw new Error("Value is not JSON data");
    }

    if (depth >= MAX_DEPTH) throw new Error("JSON is nested too deeply");
    if (ancestors.has(value)) throw new Error("JSON contains a circular reference");
    if (Object.getOwnPropertySymbols(value).length) throw new Error("JSON property names must be strings");
    const prototype: unknown = Object.getPrototypeOf(value);
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        if (prototype !== Array.prototype) throw new Error("JSON arrays must be plain arrays");
        if (Object.keys(value).length !== value.length) throw new Error("JSON arrays must contain only their indexed entries");
        const entries: string[] = [];
        for (let index = 0; index < value.length; index++) {
          entries.push(serialize(property(value, String(index)), depth + 1));
        }
        return `[${entries.join(",")}]`;
      }

      if (prototype !== null && prototype !== Object.prototype) throw new Error("JSON objects must be plain records");

      // The default comparison sorts raw UTF-16 code units. Emit each field directly
      // because JSON.stringify on a reordered object would move integer keys first.
      const fields = Object.keys(value).sort().map((key) =>
        `${serializeString(key)}:${serialize(property(value, key), depth + 1)}`);
      return `{${fields.join(",")}}`;
    } finally {
      ancestors.delete(value);
    }
  }

  return serialize(value, 0);
}
