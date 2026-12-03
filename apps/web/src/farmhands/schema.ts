import stockTraderV1Schema from "./stock-trader.v1.json";

/**
 * Minimal JSON Schema subset for Farmhand parameter forms: a flat object of string (enum, pattern, length),
 * integer/number (minimum, maximum), and boolean properties. Anything else in a schema is rejected so the form never
 * silently ignores a constraint.
 */

export type ParamValue = string | number | boolean;
export type ParamValues = Record<string, ParamValue>;

interface BaseProperty {
  title?: string;
  description?: string;
}

export interface StringProperty extends BaseProperty {
  type: "string";
  enum?: string[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  default?: string;
}

export interface NumberProperty extends BaseProperty {
  type: "integer" | "number";
  minimum?: number;
  maximum?: number;
  default?: number;
}

export interface BooleanProperty extends BaseProperty {
  type: "boolean";
  default?: boolean;
}

export type ParamProperty = StringProperty | NumberProperty | BooleanProperty;

export interface ParamSchema {
  $id: string;
  title: string;
  description?: string;
  type: "object";
  additionalProperties: false;
  required: string[];
  properties: Record<string, ParamProperty>;
}

const SUPPORTED_KEYS: Record<ParamProperty["type"], ReadonlySet<string>> = {
  string: new Set(["type", "title", "description", "enum", "pattern", "minLength", "maxLength", "default"]),
  integer: new Set(["type", "title", "description", "minimum", "maximum", "default"]),
  number: new Set(["type", "title", "description", "minimum", "maximum", "default"]),
  boolean: new Set(["type", "title", "description", "default"]),
};

/** Checks that a schema only uses the supported subset. Throws with the first unsupported construct. */
export function assertSupportedSchema(schema: unknown): ParamSchema {
  const s = schema as Partial<ParamSchema> & Record<string, unknown>;
  if (s.type !== "object") throw new Error("Farmhand schema must be an object schema.");
  if (s.additionalProperties !== false) throw new Error("Farmhand schema must set additionalProperties: false.");
  if (typeof s.$id !== "string" || typeof s.title !== "string") throw new Error("Farmhand schema needs $id and title.");
  if (!s.properties || typeof s.properties !== "object") throw new Error("Farmhand schema needs properties.");
  for (const [name, prop] of Object.entries(s.properties as unknown as Record<string, Record<string, unknown>>)) {
    const type = prop.type as ParamProperty["type"];
    const allowed = SUPPORTED_KEYS[type];
    if (!allowed) throw new Error(`Property ${name} has unsupported type ${String(prop.type)}.`);
    for (const key of Object.keys(prop)) {
      if (!allowed.has(key)) throw new Error(`Property ${name} uses unsupported keyword ${key}.`);
    }
  }
  for (const r of s.required ?? []) {
    if (!(r in s.properties)) throw new Error(`Required property ${r} is not defined.`);
  }
  return s as ParamSchema;
}

/** Defaults from the schema, with optional overrides (for example token addresses from the grant form). */
export function defaultParams(schema: ParamSchema, overrides: Partial<ParamValues> = {}): ParamValues {
  const values: ParamValues = {};
  for (const [name, prop] of Object.entries(schema.properties)) {
    const override = overrides[name];
    if (override !== undefined) values[name] = override;
    else if (prop.default !== undefined) values[name] = prop.default;
    else if (prop.type === "boolean") values[name] = false;
    else if (prop.type === "string") values[name] = prop.enum?.[0] ?? "";
  }
  return values;
}

/** Validates values against the schema. Returns errors keyed by property name ("" for object-level errors). */
export function validateParams(schema: ParamSchema, values: Record<string, unknown>): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const key of Object.keys(values)) {
    if (!(key in schema.properties)) errors[key] = "Unknown parameter.";
  }
  for (const [name, prop] of Object.entries(schema.properties)) {
    const v = values[name];
    if (v === undefined || v === "") {
      if (schema.required.includes(name)) errors[name] = "Required.";
      continue;
    }
    switch (prop.type) {
      case "string":
        if (typeof v !== "string") errors[name] = "Must be text.";
        else if (prop.enum && !prop.enum.includes(v)) errors[name] = `Must be one of ${prop.enum.join(", ")}.`;
        else if (prop.pattern && !new RegExp(prop.pattern).test(v)) errors[name] = "Has the wrong format.";
        else if (prop.minLength !== undefined && v.length < prop.minLength) errors[name] = "Too short.";
        else if (prop.maxLength !== undefined && v.length > prop.maxLength) errors[name] = "Too long.";
        break;
      case "integer":
      case "number":
        if (typeof v !== "number" || !Number.isFinite(v)) errors[name] = "Must be a number.";
        else if (prop.type === "integer" && !Number.isInteger(v)) errors[name] = "Must be a whole number.";
        else if (prop.minimum !== undefined && v < prop.minimum) errors[name] = `Must be at least ${prop.minimum}.`;
        else if (prop.maximum !== undefined && v > prop.maximum) errors[name] = `Must be at most ${prop.maximum}.`;
        break;
      case "boolean":
        if (typeof v !== "boolean") errors[name] = "Must be true or false.";
        break;
    }
  }
  return errors;
}

export interface FarmhandTemplate {
  id: string;
  name: string;
  version: number;
  schema: ParamSchema;
}

export const stockTraderV1: FarmhandTemplate = {
  id: "stock-trader",
  name: "Stock Trader",
  version: 1,
  schema: assertSupportedSchema(stockTraderV1Schema),
};
