"use client";

import Link from "next/link";
import { useState } from "react";
import { useSelectedVault, useFarm, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { FieldPlaque, Notice, PageHeading, Passport, Status, Stepper, TokenPair } from "@/components/ui";
import { art, farmhands } from "@/art/manifest";
import { SpotArt } from "@/components/SpotArt";
import { findToken } from "@/config/chains";
import {
  defaultParams,
  stockTraderV1,
  validateParams,
  type FarmhandTemplate,
  type ParamProperty,
  type ParamValue,
  type ParamValues,
} from "@/farmhands/schema";
import { useFieldName, useLocalStorage } from "@/lib/hooks";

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
 * Step 1 of the Parameters → Permissions → Review & sign flow. The form is generated from the Farmhand's versioned
 * JSON schema. Values are off-chain operating parameters kept in this browser: they are not signed and cannot widen a
 * grant.
 */
export function ConfigureScreen() {
  const { config } = useFarm();
  const { vault } = useSelectedVault();
  const [name] = useFieldName(config.id, vault);
  const template: FarmhandTemplate = stockTraderV1;
  const storageKey = `frogfarm:params:${config.id}:${vault?.toLowerCase() ?? "none"}:${template.id}:v${template.version}`;
  const [stored, setStored] = useLocalStorage(storageKey);
  const defaults = defaultParams(template.schema, {
    ...(config.stockTrader ? { stableToken: config.stockTrader.stableToken, stockToken: config.stockTrader.stockToken } : {}),
    ...(config.testnet ? { marketHoursOnly: false } : {}),
  });
  const [draft, setDraft] = useState<ParamValues | undefined>(undefined);
  const [saved, setSaved] = useState(false);
  const values: ParamValues = draft ?? parseStored(stored) ?? defaults;
  const errors = validateParams(template.schema, values);
  const valid = Object.keys(errors).length === 0;
  const json = JSON.stringify({ template: template.schema.$id, params: values }, null, 2);
  const set = (key: string, value: ParamValue) => {
    setDraft({ ...values, [key]: value });
    setSaved(false);
  };
  const save = () => {
    setStored(JSON.stringify(values));
    setDraft(undefined);
    setSaved(true);
  };
  const stable = findToken(config, String(values.stableToken ?? ""))?.symbol ?? "stable";
  const stock = findToken(config, String(values.stockToken ?? ""))?.symbol ?? "asset";

  return (
    <>
      <PageHeading
        eyebrow="Farmhands · Trading instructions"
        title="Trading instructions"
        description="Save off-chain strategy parameters for your Farmhand. These stay separate from your vault’s on-chain permissions."
      />
      <Stepper current={0} labels={["Parameters", "Permissions", "Review & sign"]} />
      {vault && <FieldPlaque name={name} config={config} />}
      {config.routeUnavailable && (
        <aside className="scarecrow-caveat" aria-label="Price Guard heads-up">
          <SpotArt asset={art.priceScarecrow} className="scarecrow-caveat-art" />
          <div>
            <strong>Price Guard heads-up on {config.name}</strong>
            <p>&ldquo;This test pool&apos;s price is far from Chainlink&apos;s real price, so I&apos;d block buy trades here to keep your vault safe.&rdquo;</p>
            <small className="muted">{config.routeUnavailable}</small>
          </div>
        </aside>
      )}
      <div className="flow-two-columns">
        <section className="card flow-form-sheet">
          <div className="card-head">
            <div>
              <span className="flow-form-kicker">
                <Icon name="tools" /> WORKING INSTRUCTIONS
              </span>
              <h2>{farmhands[config.farmhand].template}</h2>
            </div>
            <span className="flow-version-tab">v{template.version}</span>
          </div>
          <p className="muted">
            {config.testnet ? "These settings are for test-token trades. You set the vault’s limits separately." : template.schema.description}
          </p>
          <fieldset className="flow-param-group">
            <legend>
              <span>THE MARKET</span>
              <strong>The rows to tend.</strong>
            </legend>
            <div className="flow-config-pair">
              <TokenPair from={stable} to={stock} />
              <span>{config.name}</span>
            </div>
            <div className="form-grid">
              {Object.entries(template.schema.properties).map(([key, prop]) => (
                <ParamInput
                  key={key}
                  name={key}
                  prop={config.testnet ? {
                    ...prop,
                    title: prop.title?.replace(/stock/gi, "asset"),
                    description: prop.description?.replace(/stock token/gi, "test token"),
                  } : prop}
                  value={values[key]}
                  error={errors[key]}
                  required={template.schema.required.includes(key)}
                  onChange={(v) => set(key, v)}
                />
              ))}
            </div>
          </fieldset>
          {errors[""] && <p className="flow-inline-error">{errors[""]}</p>}
          <details className="flow-envelope">
            <summary>Versioned JSON parameters</summary>
            <pre className="ff-raw">{json}</pre>
          </details>
          <div className="actions flow-form-actions">
            <button type="button" className="btn btn-secondary" disabled={!valid} onClick={save}>
              Save in this browser
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setDraft(defaults)}>
              Reset to defaults
            </button>
            <Link className="btn btn-primary" href={vaultHref("/permissions", vault)} onClick={() => valid && save()}>
              Review permissions
            </Link>
          </div>
          {saved && <Notice kind="success">Working instructions saved in this browser. No grants or on-chain permissions changed.</Notice>}
          {draft && <p className="small muted">Unsaved changes.</p>}
        </section>
        <aside className="stack">
          <section className="flow-config-passport">
            <Passport farmhand={config.farmhand} chain={config} status={{ label: "Not working yet", kind: "neutral" }} compact />
          </section>
          <section className="flow-gate-note flow-permission-outline">
            {/* eslint-disable-next-line @next/next/no-img-element -- transparent spot art */}
            <img src="/art/permission-gate.webp" loading="lazy" decoding="async" alt="Farm gate representing separate on-chain permissions" />
            <div>
              <span className="eyebrow">ON-CHAIN PERMISSIONS</span>
              <h3>The fence around the field.</h3>
              <p>Operator, adapter, route, tokens, spend caps, rate limit and expiry are reviewed separately in the next step.</p>
              <div className="flow-tags">
                <Status label="Specific routes" />
                <Status label="Spend caps" />
                <Status label="Rate limit" />
                <Status label="Expiry" />
              </div>
            </div>
          </section>
        </aside>
      </div>
    </>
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
  if (prop.type === "boolean") {
    return (
      <label className="flow-check">
        <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        <span>
          {label}
          {prop.description && <small>{prop.description}</small>}
          {error && <small className="field-error">{error}</small>}
        </span>
      </label>
    );
  }
  let input;
  if (prop.type === "string" && prop.enum) {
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
    input = <input className={name.toLowerCase().includes("token") ? "mono" : undefined} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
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
      <span>{label}</span>
      {input}
      {prop.description && <small>{prop.description}</small>}
      {error && <span className="field-error">{error}</span>}
    </label>
  );
}
