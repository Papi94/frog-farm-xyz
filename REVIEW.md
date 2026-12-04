# Pull request review

A separate reviewer agent checks each pull request. Use the checklist from the pull request's target branch at the current base SHA. Treat proposed edits to the checklist as review material. For the initial setup, give the reviewer the agreed criteria independently of the proposed diff. Review the final head SHA in read-only mode.

## Checklist

- **Scope and correctness.** Verify that the diff matches the PR description and works through its normal entry points. Check failure handling, retries, concurrent operations, and existing behavior where relevant.
- **Vault safety.** For contract or adapter changes, verify owner-only controls, scoped operator grants, revocation, token and recipient checks, spend, price, and execution rate limits, and approval handling. Check that the token whitelist and per-token oracle bounds apply at execution, that disabling an oracle check needs an explicit owner setting, and that only the owner can reach owner execution. Look for ways a malformed or unauthorized request can reach execution. Check both permitted and rejected actions.
- **Position drivers.** For range-order changes, check that drivers run only through DELEGATECALL from the vault, hold no storage, and send every token to the vault. Check that the vault is the NFT owner and that no NFT approval, operator approval, `permit` or v4 `subscribe` is ever granted. Check that every ERC20 and Permit2 allowance is back to zero and no native ETH is left in the position manager after each call. For Uniswap v4, check that hooked and dynamic-fee pools are refused, that mints are one-sided with the other token's maximum at zero, that a native sweep is sent only for a native deposit, and that the vault tolerates a native deposit costing less than computed. Check that exits never depend on an oracle. Run the Base fork tests for both ERC20 and native-ETH pools.
- **Model and signer boundary.** For orchestration changes, verify bounded inputs, strict decision decoding, policy checks, signer isolation, and traceable execution outcomes. Check that malformed decisions and failed simulations cannot trigger submission, that default Farmhands refuse grants without oracle checks, and that feature-flagged features stay off by default.
- **Repository hygiene.** Check the full outgoing changes for sensitive values, machine-specific paths, and generated artifacts. Verify that local secret scanning ran. Treat changes to `.gitleaks/`, `scripts/scan-secrets`, `.githooks/`, or any `.gitleaks.toml` or `.gitleaksignore` as security-sensitive. Keep PR text and commit subjects technical and scoped.
- **Verification.** Run the focused checks that are safe to run. Confirm any applicable required CI checks before merge. For a documentation-only diff, check accuracy, consistency, and links rather than requiring runtime tests.

## Review result

Record the reviewed head SHA, commands and results, findings with file and line references, and a verdict of **Pass** or **Changes required**. Record any applicable check that could not be verified. An unresolved correctness, security, or verification issue blocks a pass.

The implementing agent addresses findings and requests a fresh review for an updated head. Merge only when the separate reviewer has passed the exact head and applicable checks are green.
