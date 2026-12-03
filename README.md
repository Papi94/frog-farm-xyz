# Frog Farm

Frog Farm is a DeFi smart vault that lets owners delegate specific on-chain actions to automated strategies. Each strategy, called a Farmhand, operates under permissions the vault enforces.

## Development

Install the [Gitleaks 8.30.1 release](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1) for your platform and run `./scripts/setup-hooks` after cloning. Put the binary on your `PATH` or set `frogfarm.gitleaksPath` in your local Git configuration to the scanner executable. See [AGENTS.md](AGENTS.md) for the contribution workflow. The hooks scan with the tracked rules in `.gitleaks/frogfarm.toml`, which add EVM private keys, keyed RPC URLs, and seed phrases to the defaults; run `./scripts/test-secret-rules` after changing them.

See [design.md](design.md) for the vault, Farmhands, and chain integration plan.
