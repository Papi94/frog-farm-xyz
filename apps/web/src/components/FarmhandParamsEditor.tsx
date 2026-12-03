"use client";

import { useState } from "react";
import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import {
  defaultParams,
  stockTraderV1,
  validateParams,
  type FarmhandTemplate,
  type ParamProperty,
  type ParamValue,
  type ParamValues,
} from "@/farmhands/schema";
import { useLocalStorage } from "@/lib/hooks";
import { Callout, Section } from "./ui";

function parseStored(raw: string | null): ParamValues | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ParamValues) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Edits a Farmhand's operating parameters from its versioned JSON schema. These are off-chain strategy settings kept
 * in this browser for now; they are not signed and do not change what the vault allows.
 */
export function FarmhandParamsEditor({ config, vault }: { config: ChainConfig; vault: Address }) {
  const template: FarmhandTemplate = stockTraderV1;
  const storageKey = `frogfarm:params:${config.id}:${vault.toLowerCase()}:${template.id}:v${template.version}`;
  const [stored, setStored] = useLocalStorage(storageKey);
  const defaults = defaultParams(template.schema, {
    ...(config.stockTrader
      ? { stableToken: config.stockTrader.stableToken, stockToken: config.stockTrader.stockToken }
      : {}),
  });
  const [draft, setDraft] = useState<ParamValues | undefined>(undefined);
  const values: ParamValues = draft ?? parseStored(stored) ?? defaults;
  const errors = validateParams(template.schema, values);
  const valid = Object.keys(errors).length === 0;
  const json = JSON.stringify({ template: template.schema.$id, params: values }, null, 2);

  const set = (name: string, value: ParamValue) => setDraft({ ...values, [name]: value });

  return (
    <Section title={`${template.name} v${template.version} parameters`}>
      <Callout tone="info">
        Operating parameters for the Farmhand, rendered from <code>{template.schema.$id}</code>. They are not signed and
        cannot widen a grant: the vault enforces the grant limits and oracle floor regardless of these values.
      </Callout>
      {template.schema.description && <p className="small muted">{template.schema.description}</p>}
      <div className="grid2">
        {Object.entries(template.schema.properties).map(([name, prop]) => (
          <ParamInput
            key={name}
            name={name}
            prop={prop}
            value={values[name]}
            error={errors[name]}
            required={template.schema.required.includes(name)}
            onChange={(v) => set(name, v)}
          />
        ))}
      </div>
      {errors[""] && <p className="error">{errors[""]}</p>}
      <div className="row">
        <button
          type="button"
          disabled={!valid}
          onClick={() => {
            setStored(JSON.stringify(values));
            setDraft(undefined);
          }}
        >
          Save in this browser
        </button>
        <button type="button" className="secondary" onClick={() => setDraft(defaults)}>
          Reset to defaults
        </button>
        <button type="button" className="secondary" disabled={!valid} onClick={() => navigator.clipboard.writeText(json)}>
          Copy JSON
        </button>
        {draft && <span className="muted small">Unsaved changes</span>}
      </div>
      <pre className="raw">{json}</pre>
    </Section>
  );
}

function ParamInput({
  name,
  prop,
  value,
  error,
  required,
  onChange,
}: {
  name: string;
  prop: ParamProperty;
  value: ParamValue | undefined;
  error?: string;
  required: boolean;
  onChange: (value: ParamValue) => void;
}) {
  const label = `${prop.title ?? name}${required ? "" : " (optional)"}`;
  let input;
  if (prop.type === "boolean") {
    return (
      <label className="check">
        <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        {label}
        {prop.description && <span className="small muted"> {prop.description}</span>}
        {error && <span className="error small"> {error}</span>}
      </label>
    );
  } else if (prop.type === "string" && prop.enum) {
    input = (
      <select value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
        {prop.enum.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    );
  } else if (prop.type === "string") {
    input = <input value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
  } else {
    input = (
      <input
        type="number"
        min={prop.minimum}
        max={prop.maximum}
        step={prop.type === "integer" ? 1 : "any"}
        value={typeof value === "number" && Number.isFinite(value) ? value : ""}
        onChange={(e) => onChange(e.target.value === "" ? Number.NaN : Number(e.target.value))}
      />
    );
  }
  return (
    <label className="field">
      {label}
      {input}
      {prop.description && <span className="small muted">{prop.description}</span>}
      {error && <span className="error small">{error}</span>}
    </label>
  );
}
