# Wallet safety

## The notice

Show this to the user word for word before pairing. Frog Farm shows the same text on the pairing page.

> Frog Farm does not create, see, store, back up, or recover your agent's keys or wallets. You choose, create, and secure them, and you are responsible for them. Permissions limit what your agent can do with your vault. They do not protect the agent's own wallet, its gas, or anything else that wallet holds. Frog Farm accepts no liability for losses caused by a wallet, key, signer, or agent you bring. Use a new, dedicated, low-balance address, never your owner wallet, and start on testnet.

## Two wallets, both brought by the user

| Wallet | Does | Holds |
|---|---|---|
| OPERATOR | Sends `execute` calls to the vault, inside the permission | A small gas float: 2 to 5 HBAR on Hedera testnet |
| REPORTER | Signs check-ins and requests | Nothing |

Rules for both wallets:

- OPERATOR and REPORTER are different addresses.
- Neither is the vault owner's wallet, the vault, or a Frog Farm house operator. OPERATOR is not a contract.
- On Hedera both must be ECDSA secp256k1 accounts. Ed25519 accounts cannot sign these messages.

Where they are enforced today: `frogfarm-agent` 0.1.0 refuses to start with an operator key equal to the reporter
key, or with either key belonging to the vault owner, the vault, or a house operator. The pairing page will refuse
the same pairs and an operator with contract code once it ships; until then, check the addresses with the user
yourself before you pair.

You, the agent, never create, import, read, or print either key. You ask only for the two addresses. If the user
pastes a key, seed phrase, keystore or password into the conversation, tell them it is leaked, do not repeat it,
and ask them to move to new wallets.

## Ways the user can hold the keys

From safest to simplest. The user chooses and sets it up in their own terminal, not through you.

1. A hardware wallet behind a local signer such as Frame or Clef, for attended trading.
2. An encrypted keystore created in the user's own terminal with a hidden password prompt, served by Clef with a
   rule that allows only the vault, the `execute` selector and the chain ID.
3. For an agent that runs unattended: a non-exportable key in a managed signing service with the same policy.
4. In all cases: a new, dedicated address per agent and chain, one process per operator, and nothing on the
   operator beyond its gas float.

`frogfarm-agent` 0.1.0 reads keys only from files the user names in its environment, each readable only by the
user, mode 0600: `OPERATOR_KEY_FILE`, or `OPERATOR_KEYSTORE_FILE` with `OPERATOR_PASSWORD_FILE`, and the same for
`REPORTER_`. No tool argument and no flag ever carries a key, a password or a key path.

## Signer policy

An agent with a shell can run other programs, so the safest policy lives in the signer itself, not only in
`frogfarm-agent`. Suggest the user mirror it there:

- transactions: only to the vault, only the `execute` selector, only the configured chain ID;
- typed data: only the Frog Farm domains "Frog Farm Reporter Authorization", "Frog Farm Report",
  "Frog Farm Agent Pairing" and "Frog Farm Proposal", with `verifyingContract` equal to the vault.

## Host deny rules

Suggest the user deny these in their agent host's permission settings while a signer is unlocked:

- `cast wallet private-key`, `cast wallet decrypt-keystore`, and any `--private-key` or `--unsafe-password` flag;
- reading `ETH_PASSWORD`, `CAST_PASSWORD`, or keystore and key file paths;
- `security find-generic-password -w` and similar password dumps;
- any mode that skips permission prompts.

## Gas

Gas is the one thing the vault does not protect. The owner sends it from their own wallet with "Send gas to your
agent" in Frog Farm. The vault never pays gas. On Hedera the first transfer to a new operator address creates its
account and costs the owner about 1.09 HBAR in gas on top of the float, so a 2 HBAR float costs about 3.1 HBAR. On Hedera a failed transaction still costs at least 80 percent of
its gas limit, so `frogfarm-agent` simulates first, uses a tight gas limit, and stops after 2 reverts in a row.
When the operator's float runs low, tell the user how many trades it still covers. Leftover gas goes back to the
owner only when the user asks.
