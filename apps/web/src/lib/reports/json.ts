/** Parse bounded JSON without silently accepting duplicate members, including escaped aliases. */
export function strictJson(source: string): unknown {
  const value: unknown = JSON.parse(source);
  const tokens = /"(?:(?:\\.)|[^"\\])*"|[{}[\]:,]|[^\s{}[\]:,"]+/gs;
  const stream = source.matchAll(tokens);
  let token = stream.next().value?.[0];
  function take() {
    const current = token;
    token = stream.next().value?.[0];
    return current;
  }
  function visit(depth: number) {
    if (depth > 32) throw new Error("JSON is nested too deeply");
    const start = take();
    if (start === "{") {
      const seen = new Set<string>();
      while (token !== "}") {
        const key = JSON.parse(take()!) as string;
        if (seen.has(key)) throw new Error("Duplicate JSON member");
        seen.add(key);
        take(); // colon
        visit(depth + 1);
        if (token === ",") take();
      }
      take();
    } else if (start === "[") {
      while (token !== "]") {
        visit(depth + 1);
        if ((token as string | undefined) === ",") take();
      }
      take();
    }
  }
  visit(0);
  return value;
}

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return object(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
