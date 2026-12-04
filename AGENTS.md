# Frog Farm engineering instructions

## Contributions

- Start each scoped change on a branch from the current `main`. Keep the branch focused and open a pull request. Have a separate agent review the exact PR head using [REVIEW.md](REVIEW.md) before merging.
- Commit coherent changes as they pass the relevant checks. Use short, technical subjects such as `Validate Farmhand trade limits`. Explain design rationale or verification in the body when helpful. Base commit messages and pull requests on the code and verifiable behavior.
- End every commit that an AI agent wrote or co-wrote with a `Co-Authored-By:` trailer in the final trailer block, after a blank line that ends the body, naming the model that actually made the change, such as `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Sub-agents add their own model's trailer even when the parent agent uses a different model. Use the model vendor's noreply address when it publishes one. Otherwise omit the email and name the model and agent harness, such as `Co-Authored-By: DeepSeek V4.1 Flash via OpenCode`.
- Install repository hooks with `./scripts/setup-hooks`. Review the staged diff before committing and review every outgoing commit before pushing. Fix secret findings before retrying. Keep real secrets outside the checkout and use placeholders in tracked configuration examples.
- Verify the normal entry point for every change. For security-sensitive contract changes, cover a valid action, a rejected action, and authorization revocation.

## Architecture

- Vault owners control funds, adapters, permissions, and operator revocation. Treat operator requests and model output as untrusted inputs.
- Keep chain-specific settings in explicit deployment configuration. Use typed adapters and enforce permission checks on-chain.
- Keep secrets and signing access out of model inputs. Validate provider output against a bounded action schema before simulation and signing.
- The vault's per-token Chainlink price check is the owner's option, and Farmhands trade with it on or off. With it on, a token's spread must be at or below the recommended default and the minimum output is at least the vault's oracle floor. With it off, the minimum output comes from a fresh on-chain venue quote less the owner's slippage limit, is never zero, and a swap without a quote holds (design.md, "Price check optional"). On mainnets the check may be off only through a guarded adapter, whose TWAP floor is on-chain (`unbounded-price` otherwise). Only the owner can turn the check off. Treat owner execution as an owner-only advanced feature. Agents never hold owner keys or call owner execution; agent-proposed transactions reach it only through the owner's own signature.
- Keep unreleased risky features, such as agent-proposed transactions, behind feature flags that are off by default. Document their guardrails in `design.md` before enabling them.
