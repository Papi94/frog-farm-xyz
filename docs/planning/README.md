# Planning documents

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

These are a selection of the working documents Frog Farm was planned and built from during the ETHGlobal hackathon, 4 to 6 December 2026. Local paths, host names and credential details are replaced with placeholders such as `<tmp>` and `<home>`. Where a document and the code disagree, [design.md](../../design.md) and the code are current.

## Product and specs

- [BYO-AGENT-SPEC.md](product-and-specs/BYO-AGENT-SPEC.md): the bring-your-own-agent spec: skill, CLI, read API and owner-signed requests.
- [ADAPTER-EXTENSIBILITY.md](product-and-specs/ADAPTER-EXTENSIBILITY.md): how an agent builds and proposes a vault adapter, and how the owner approves it.
- [FARMHAND-SETTINGS-SPEC.md](product-and-specs/FARMHAND-SETTINGS-SPEC.md): hiring a Farmhand: settings, validation and binding to the on-chain permit.

## Agents and strategies

- [studies/DETERMINISTIC-LAYER-BACKTEST.md](agents-and-strategies/studies/DETERMINISTIC-LAYER-BACKTEST.md): two-year backtest of the first roster's rules, and why hosted Farmhands stayed on testnet.
- [studies/WEATHERVANE-V2-STRATEGY.md](agents-and-strategies/studies/WEATHERVANE-V2-STRATEGY.md): the Weathervane rulebook, `regime-switch-2.0.0`.
- [studies/WEATHERVANE-V2-RESULTS.md](agents-and-strategies/studies/WEATHERVANE-V2-RESULTS.md): the backtest evidence for Weathervane 2.0.
- [studies/TRENCH-DIGGER-BACKTEST.md](agents-and-strategies/studies/TRENCH-DIGGER-BACKTEST.md): Trench Digger's dip-buying variants against DCA, lump sum and random timing.

## Design and UX

- [BYO-UX-AUDIT.md](design-and-ux/BYO-UX-AUDIT.md): audit of the bring-your-own-agent screens.
- [FIRST-RUN-FLOW-AUDIT.md](design-and-ux/FIRST-RUN-FLOW-AUDIT.md): first-run flow audit with a read-only wallet.
- [DESIGN-REVIEW-ONBOARDING-AND-VAULT.md](design-and-ux/DESIGN-REVIEW-ONBOARDING-AND-VAULT.md): design review of onboarding and the live vault pages.

## Reviews and QA

- [VERIFICATION.md](reviews-and-qa/VERIFICATION.md): Sourcify verification of the deployed testnet contracts.
- [QA-LIVE.md](reviews-and-qa/QA-LIVE.md): a walkthrough of the live site on both testnets, as a judge would see it.
- [WEATHERVANE-V2-VERIFICATION.md](reviews-and-qa/WEATHERVANE-V2-VERIFICATION.md): an independent re-run of the Weathervane 2.0 study.
- [pr-reviews/PR106-ROUND1.md](reviews-and-qa/pr-reviews/PR106-ROUND1.md) and [PR106-ROUND2.md](reviews-and-qa/pr-reviews/PR106-ROUND2.md): two rounds of independent review on one PR.

## Process

- [PR-REVIEW-PROMPT.md](process/PR-REVIEW-PROMPT.md): the standing prompt for the independent, read-only PR reviewer.
