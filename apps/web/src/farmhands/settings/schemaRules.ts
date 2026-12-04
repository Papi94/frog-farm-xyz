import { object } from "@/lib/reports/json";

type Node = boolean | {
  $ref?: string;
  $defs?: Readonly<Record<string, Node>>;
  type?: string;
  const?: unknown;
  enum?: readonly unknown[];
  properties?: Readonly<Record<string, Node>>;
  required?: readonly string[];
  additionalProperties?: Node;
  oneOf?: readonly Node[];
  if?: Node;
  then?: Node;
  else?: Node;
  not?: Node;
  items?: Node;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
};

export type SettingsIssue = { path: string; message: string; code?: string };

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, i) => jsonEqual(value, b[i]));
  if (object(a) && object(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
  }
  return false;
}

function hasType(value: unknown, type: string): boolean {
  switch (type) {
    case "null": return value === null;
    case "object": return object(value);
    case "array": return Array.isArray(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "string": return typeof value === "string";
    case "boolean": return typeof value === "boolean";
    default: return false;
  }
}

const patterns = new Map<string, RegExp>();
function patternMatches(value: string, pattern: string) {
  let re = patterns.get(pattern);
  if (!re) {
    // Match the backend's end-of-string anchor even when the input ends in a line break.
    re = new RegExp(pattern.replace(/(?<!\\)\$$/, "(?![\\s\\S])"), "u");
    patterns.set(pattern, re);
  }
  return re.test(value);
}

/** Applies the JSON Schema subset accepted by the settings generator. Validation never coerces input. */
export function schemaIssues(root: Node, value: unknown): SettingsIssue[] {
  const issues: SettingsIssue[] = [];
  function visit(node: Node, input: unknown, path: string, out: SettingsIssue[]) {
    const issue = (message: string) => { out.push({ path, message }); };
    const passes = (child: Node) => {
      const nested: SettingsIssue[] = [];
      visit(child, input, path, nested);
      return nested.length === 0;
    };
    if (typeof node === "boolean") {
      if (!node) issue("This value is not allowed.");
      return;
    }
    if (node.$ref) {
      if (typeof root !== "object") throw new Error("Invalid generated settings schema.");
      const ref = root.$defs?.[node.$ref.slice("#/$defs/".length)];
      if (ref === undefined) throw new Error("Invalid generated settings schema reference.");
      visit(ref, input, path, out);
    }
    if (node.type && !hasType(input, node.type)) {
      issue(`Use ${node.type}.`);
      return;
    }
    if (node.const !== undefined && !jsonEqual(input, node.const)) issue("Choose the required value.");
    if (node.enum && !node.enum.some((option) => jsonEqual(input, option))) issue("Choose an allowed value.");
    if (node.oneOf && node.oneOf.filter(passes).length !== 1) issue("Choose exactly one allowed form.");
    if (node.not !== undefined && passes(node.not)) issue("This value is not allowed.");
    if (node.if !== undefined) {
      const conditional = passes(node.if) ? node.then : node.else;
      if (conditional !== undefined) visit(conditional, input, path, out);
    }

    if (object(input)) {
      for (const key of node.required ?? []) if (!Object.hasOwn(input, key)) out.push({ path: `${path}.${key}`, message: "This field is required." });
      for (const key of Object.keys(input)) {
        const child = node.properties && Object.hasOwn(node.properties, key) ? node.properties[key] : node.additionalProperties;
        if (child !== undefined) visit(child, input[key], `${path}.${key}`, out);
      }
    } else if (Array.isArray(input)) {
      if ((node.minItems !== undefined && input.length < node.minItems) ||
          (node.maxItems !== undefined && input.length > node.maxItems)) issue("The number of items is outside the allowed range.");
      else if (node.items !== undefined) input.forEach((item, i) => visit(node.items!, item, `${path}[${i}]`, out));
    } else if (typeof input === "string") {
      const length = [...input].length;
      if ((node.minLength !== undefined && length < node.minLength) ||
          (node.maxLength !== undefined && length > node.maxLength)) issue("The text length is outside the allowed range.");
      if (node.pattern && !patternMatches(input, node.pattern)) issue("The text has an invalid format.");
    } else if (typeof input === "number") {
      if ((node.minimum !== undefined && input < node.minimum) || (node.maximum !== undefined && input > node.maximum) ||
          (node.exclusiveMinimum !== undefined && input <= node.exclusiveMinimum)) issue("The number is outside the allowed range.");
    }
  }
  visit(root, value, "$", issues);
  return issues;
}
