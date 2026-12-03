#!/usr/bin/env node
// Prints keyless public HTTPS RPC URLs from Chainlist for the given chain IDs.
// It only prints. Review the output and edit deploy/chains.json by hand.
//
// Usage:
//   node deploy/scripts/chainlist-rpcs.mjs [--json] [--no-tracking] [--file rpcs.json] <chainId>...
//   node deploy/scripts/chainlist-rpcs.mjs 8453 84532 296 295
//
// --file reads a saved copy of https://chainlist.org/rpcs.json instead of fetching it.
// --no-tracking keeps only endpoints whose Chainlist privacy entry is "none".
// --json prints {chainId: [{url, tracking}]} instead of text.

import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const CHAINLIST_URL = "https://chainlist.org/rpcs.json";
const FETCH_TIMEOUT_MS = 30_000;

function usage(message) {
  if (message) console.error(`error: ${message}`);
  console.error(
    "usage: chainlist-rpcs.mjs [--json] [--no-tracking] [--file rpcs.json] <chainId>...",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { json: false, noTracking: false, file: null, chainIds: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--no-tracking") opts.noTracking = true;
    else if (arg === "--file") {
      opts.file = argv[++i];
      if (!opts.file) usage("--file needs a path");
    } else if (arg === "-h" || arg === "--help") usage();
    else if (/^\d+$/.test(arg)) opts.chainIds.push(Number(arg));
    else usage(`unknown argument ${arg}`);
  }
  if (opts.chainIds.length === 0) usage("give at least one chain ID");
  return opts;
}

// Chainlist marks key-bearing URLs with ${...} templates, but some entries embed a key directly in the path or
// query. Reject both, plus anything that is not plain HTTPS. Keyless public RPCs need no query string, so any query
// string fails closed (for example ?projectId=, ?auth= or ?dkey=).
const KEY_PATTERNS = [
  /\$\{/, // template placeholder such as ${INFURA_API_KEY}
  /[{}]/,
  /api[-_]?key/i,
  /[?&](key|token|apikey|access_token)=/i,
  /\/[0-9a-f]{24,}(\/|$)/i, // long hex token path segment
  /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/|$)/i, // UUID path segment
];

export function isKeylessHttps(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.search || parsed.hash) return false;
  return !KEY_PATTERNS.some((re) => re.test(url));
}

export function keylessRpcs(chains, chainId, { noTracking = false } = {}) {
  const chain = chains.find((c) => c.chainId === chainId);
  if (!chain) return null;
  const seen = new Set();
  const rpcs = [];
  for (const entry of chain.rpc ?? []) {
    const url = typeof entry === "string" ? entry : entry?.url;
    const tracking = typeof entry === "string" ? undefined : entry?.tracking;
    if (typeof url !== "string" || !isKeylessHttps(url)) continue;
    if (noTracking && tracking !== "none") continue;
    const normalized = url.replace(/\/+$/, "");
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    rpcs.push({ url: normalized, tracking: tracking ?? "unknown" });
  }
  return { name: chain.name, rpcs };
}

async function loadChains(file) {
  if (file) return JSON.parse(await readFile(file, "utf8"));
  const res = await fetch(CHAINLIST_URL, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${CHAINLIST_URL} returned HTTP ${res.status}`);
  return res.json();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const chains = await loadChains(opts.file);
  if (!Array.isArray(chains)) throw new Error("unexpected Chainlist format: expected an array of chains");

  const out = {};
  let missing = false;
  for (const chainId of opts.chainIds) {
    const result = keylessRpcs(chains, chainId, opts);
    if (!result) {
      console.error(`chain ${chainId}: not found on Chainlist`);
      missing = true;
      continue;
    }
    out[chainId] = result.rpcs;
    if (!opts.json) {
      console.log(`# ${chainId} ${result.name} (${result.rpcs.length} keyless HTTPS RPCs)`);
      for (const { url, tracking } of result.rpcs) console.log(`${url}\ttracking=${tracking}`);
    }
  }
  if (opts.json) console.log(JSON.stringify(out, null, 2));
  if (missing) process.exitCode = 1;
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(`error: ${err.message}`);
    process.exit(1);
  });
}
