// Run with: node --test deploy/scripts/
import assert from "node:assert/strict";
import { test } from "node:test";
import { isKeylessHttps, keylessRpcs } from "./chainlist-rpcs.mjs";

const chains = [
  {
    name: "Example",
    chainId: 1234,
    rpc: [
      { url: "https://rpc.example.org/", tracking: "none" },
      { url: "https://rpc.example.org", tracking: "none" },
      "https://plain-string.example.org",
      { url: "wss://ws.example.org", tracking: "none" },
      { url: "http://insecure.example.org", tracking: "none" },
      { url: "https://mainnet.infura.io/v3/${INFURA_API_KEY}" },
      { url: "https://rpc.example.info/base/0123456789abcdef0123456789abcdef", tracking: "limited" },
      { url: "https://api.example.io/00000000-0000-4000-8000-000000000000", tracking: "limited" },
      { url: "https://rpc.example.net/?apikey=abc", tracking: "none" },
      { url: "https://user:pass@rpc.example.net", tracking: "none" },
      { url: "https://tracked.example.org", tracking: "yes" },
    ],
  },
];

test("keeps only keyless HTTPS endpoints, deduplicated", () => {
  const { name, rpcs } = keylessRpcs(chains, 1234);
  assert.equal(name, "Example");
  assert.deepEqual(
    rpcs.map((r) => r.url),
    ["https://rpc.example.org", "https://plain-string.example.org", "https://tracked.example.org"],
  );
  assert.equal(rpcs[1].tracking, "unknown");
});

test("--no-tracking keeps only tracking=none", () => {
  const { rpcs } = keylessRpcs(chains, 1234, { noTracking: true });
  assert.deepEqual(rpcs.map((r) => r.url), ["https://rpc.example.org"]);
});

test("unknown chains return null", () => {
  assert.equal(keylessRpcs(chains, 1), null);
});

test("rejects malformed URLs", () => {
  assert.equal(isKeylessHttps("not a url"), false);
  assert.equal(isKeylessHttps("https://testnet.hashio.io/api"), true);
  for (const keyed of [
    "https://rpc.example.org/?projectId=abc",
    "https://rpc.example.org/v1?auth=abc",
    "https://lb.example.org/ogrpc?network=base&dkey=abc",
    "https://rpc.example.org/#token",
  ]) {
    assert.equal(isKeylessHttps(keyed), false, keyed);
  }
});
