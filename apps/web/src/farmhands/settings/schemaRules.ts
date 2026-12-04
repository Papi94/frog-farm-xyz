import { object } from "@/lib/reports/json";

export type SchemaNode = boolean | {
  $ref?: string;
  $defs?: Readonly<Record<string, SchemaNode>>;
  type?: string | readonly string[];
  const?: unknown;
  enum?: readonly unknown[];
  properties?: Readonly<Record<string, SchemaNode | undefined>>;
  required?: readonly string[];
  additionalProperties?: SchemaNode;
  propertyNames?: SchemaNode;
  maxProperties?: number;
  oneOf?: readonly SchemaNode[];
  allOf?: readonly SchemaNode[];
  if?: SchemaNode;
  then?: SchemaNode;
  else?: SchemaNode;
  not?: SchemaNode;
  items?: SchemaNode;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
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
    case "integer": return typeof value === "number" && Number.isSafeInteger(value);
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
export function schemaIssues(root: SchemaNode, value: unknown, external: Readonly<Record<string, SchemaNode>> = {}): SettingsIssue[] {
  const issues: SettingsIssue[] = [];
  function visit(node: SchemaNode, input: unknown, path: string, out: SettingsIssue[], document: SchemaNode) {
    const issue = (message: string) => { out.push({ path, message }); };
    const passes = (child: SchemaNode) => {
      const nested: SettingsIssue[] = [];
      visit(child, input, path, nested, document);
      return nested.length === 0;
    };
    if (typeof node === "boolean") {
      if (!node) issue("This value is not allowed.");
      return;
    }
    if (node.$ref) {
      const local = node.$ref.startsWith("#/$defs/");
      const ref = local && typeof document === "object" ? document.$defs?.[node.$ref.slice("#/$defs/".length)] : external[node.$ref];
      if (ref === undefined) throw new Error("Invalid schema reference.");
      visit(ref, input, path, out, local ? document : ref);
    }
    const types = typeof node.type === "string" ? [node.type] : node.type;
    if (types && !types.some((type) => hasType(input, type))) {
      issue(`Use ${types.join(" or ")}.`);
      return;
    }
    if (node.const !== undefined && !jsonEqual(input, node.const)) issue("Choose the required value.");
    if (node.enum && !node.enum.some((option) => jsonEqual(input, option))) issue("Choose an allowed value.");
    if (node.oneOf && node.oneOf.filter(passes).length !== 1) issue("Choose exactly one allowed form.");
    node.allOf?.forEach((child) => visit(child, input, path, out, document));
    if (node.not !== undefined && passes(node.not)) issue("This value is not allowed.");
    if (node.if !== undefined) {
      const conditional = passes(node.if) ? node.then : node.else;
      if (conditional !== undefined) visit(conditional, input, path, out, document);
    }

    if (object(input)) {
      for (const key of node.required ?? []) if (!Object.hasOwn(input, key)) out.push({ path: `${path}.${key}`, message: "This field is required." });
      if (node.maxProperties !== undefined && Object.keys(input).length > node.maxProperties) issue("Too many fields.");
      for (const key of Object.keys(input)) {
        if (node.propertyNames !== undefined) visit(node.propertyNames, key, `${path}.${key}`, out, document);
        const child = node.properties && Object.hasOwn(node.properties, key) ? node.properties[key] : node.additionalProperties;
        if (child !== undefined) visit(child, input[key], `${path}.${key}`, out, document);
      }
    } else if (Array.isArray(input)) {
      if ((node.minItems !== undefined && input.length < node.minItems) ||
          (node.maxItems !== undefined && input.length > node.maxItems)) issue("The number of items is outside the allowed range.");
      else if (node.items !== undefined) input.forEach((item, i) => visit(node.items!, item, `${path}[${i}]`, out, document));
      if (node.uniqueItems && input.some((item, i) => input.slice(0, i).some((other) => jsonEqual(item, other)))) issue("Use distinct items.");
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
  visit(root, value, "$", issues, root);
  return issues;
}
