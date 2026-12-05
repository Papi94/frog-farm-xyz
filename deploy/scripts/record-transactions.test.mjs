// Run with: node --test deploy/scripts/
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertSafeIntegers, fillRecord } from "./record-transactions.mjs";

const FAUCET = "0xac2531C63a6745Bce6A65Ca20DFe1A64565d6EE4";
const TUSDC = "0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4";
const TWBTC = "0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5";
const FROM = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9";

const tx = (hash, contractName, fn, contractAddress, args) => ({
  hash, contractName, function: fn, contractAddress, arguments: args, transaction: { from: FROM, to: fn ? contractAddress : null },
});
const broadcast = {
  chain: 84532,
  transactions: [
    tx("0x01", "TestnetFaucet", null, FAUCET),
    tx("0x02", null, "mint(address,uint256)", TUSDC, [FAUCET, "1000"]),
    tx("0x03", null, "mint(address,uint256)", TWBTC, [FAUCET, "10"]),
  ],
  receipts: ["0x01", "0x02", "0x03"].map((transactionHash) => ({ transactionHash, status: "0x1" })),
};
const record = { chainId: 84532, faucet: FAUCET, tUSDC: { address: TUSDC }, tWBTC: { address: TWBTC }, transactions: [] };

test("fills the transaction list as objects with lowercased addresses", () => {
  const out = fillRecord(record, broadcast);
  assert.equal(out.transactions.length, 3);
  assert.deepEqual(out.transactions[0], {
    contractName: "TestnetFaucet", function: null, hash: "0x01", contractAddress: FAUCET.toLowerCase(), to: null,
    status: "0x1", from: FROM.toLowerCase(),
  });
  assert.equal(out.faucet, FAUCET);
});

test("fills the named faucet form", () => {
  assert.deepEqual(fillRecord(record, broadcast, { faucet: true }).transactions, { deploy: "0x01", mintTUSDC: "0x02", mintTWBTC: "0x03" });
});

test("refuses a failed transaction, another chain, or an unsafe integer", () => {
  const failed = { ...broadcast, receipts: broadcast.receipts.map((r, i) => (i === 1 ? { ...r, status: "0x0" } : r)) };
  assert.throws(() => fillRecord(record, failed), /status 0x0/);
  assert.throws(() => fillRecord({ ...record, chainId: 296 }, broadcast), /chain 296/);
  assert.throws(() => assertSafeIntegers({ a: { b: 2 ** 60 } }), /\$\.a\.b/);
  assert.doesNotThrow(() => assertSafeIntegers({ a: "1152921504606846976", b: 2 ** 52 }));
});
