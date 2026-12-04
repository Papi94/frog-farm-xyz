// Fills a deployment record's `transactions` from the forge broadcast that wrote it, so committed records carry the
// hashes as objects instead of a pointer to the gitignored broadcast file.
//
//   node deploy/scripts/record-transactions.mjs <record.json> <contracts/broadcast/<script>/<chainId>/run-latest.json>
//   node deploy/scripts/record-transactions.mjs --faucet <testnet-faucet record> <run-latest.json>
//
// The default writes an array of {contractName, function, hash, contractAddress, to, status, from}, in broadcast
// order. --faucet writes the named form the Hedera testnet faucet record uses: {deploy, mintTUSDC, mintTWBTC}, taken
// from the TestnetFaucet creation and the two mints to the faucet. Every receipt must have status 0x1, and the record
// and the broadcast must be for the same chain. Other fields of the record are left as they are.
import { readFileSync, writeFileSync } from "node:fs";

const lc = (v) => (typeof v === "string" ? v.toLowerCase() : v);

/** The record's transactions from a broadcast file's parsed JSON. */
export function transactionList(broadcast) {
  const { transactions = [], receipts = [] } = broadcast;
  if (transactions.length === 0 || transactions.length !== receipts.length) {
    throw new Error(`broadcast has ${transactions.length} transactions and ${receipts.length} receipts`);
  }
  return transactions.map((tx, i) => {
    const r = receipts[i];
    if (lc(r.transactionHash) !== lc(tx.hash)) throw new Error(`receipt ${i} is for ${r.transactionHash}, not ${tx.hash}`);
    if (r.status !== "0x1") throw new Error(`transaction ${tx.hash} has status ${r.status}`);
    return {
      contractName: tx.contractName ?? null,
      function: tx.function ?? null,
      hash: tx.hash,
      contractAddress: lc(tx.contractAddress ?? null),
      to: lc(tx.transaction?.to ?? null),
      status: r.status,
      from: lc(tx.transaction?.from ?? null),
    };
  });
}

/** The named faucet transactions of a TestnetFaucet deployment, as in deploy/records/296/testnet-faucet-*.json. */
export function faucetTransactions(record, broadcast) {
  const list = transactionList(broadcast);
  const faucet = lc(record.faucet);
  const deploy = list.find((t) => t.contractName === "TestnetFaucet" && t.function === null && t.contractAddress === faucet);
  const mintTo = (token) =>
    broadcast.transactions.find(
      (t) => t.function === "mint(address,uint256)" && lc(t.contractAddress) === lc(token) && lc(t.arguments?.[0]) === faucet,
    )?.hash;
  const named = { deploy: deploy?.hash, mintTUSDC: mintTo(record.tUSDC?.address), mintTWBTC: mintTo(record.tWBTC?.address) };
  for (const [k, v] of Object.entries(named)) if (!v) throw new Error(`no ${k} transaction for faucet ${record.faucet}`);
  return named;
}

/** Throws if parsing lost precision: an integer above 2^53 must be a string in a record. */
export function assertSafeIntegers(value, path = "$") {
  if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new Error(`${path} is an integer above 2^53; write it as a string so JSON readers keep it exact`);
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) assertSafeIntegers(v, `${path}.${k}`);
  }
}

/** The record with `transactions` filled from the broadcast. */
export function fillRecord(record, broadcast, { faucet = false } = {}) {
  assertSafeIntegers(record);
  if (Number(broadcast.chain) !== Number(record.chainId)) {
    throw new Error(`record is for chain ${record.chainId}, broadcast for ${broadcast.chain}`);
  }
  return { ...record, transactions: faucet ? faucetTransactions(record, broadcast) : transactionList(broadcast) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const faucet = args[0] === "--faucet";
  const [recordPath, broadcastPath] = faucet ? args.slice(1) : args;
  if (!recordPath || !broadcastPath) {
    console.error("usage: record-transactions.mjs [--faucet] <record.json> <run-latest.json>");
    process.exit(2);
  }
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  const broadcast = JSON.parse(readFileSync(broadcastPath, "utf8"));
  writeFileSync(recordPath, JSON.stringify(fillRecord(record, broadcast, { faucet }), null, 2) + "\n");
}
