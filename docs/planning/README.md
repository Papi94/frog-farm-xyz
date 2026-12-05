# Planning documents

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

These are the specs, studies, reviews, prompts and agent briefs that Frog Farm was planned and built from during the ETHGlobal hackathon, 4 to 6 December 2026. They are copies of working documents. Local paths, host names, secret-store item names and credential details are replaced with placeholders such as `<tmp>`, `<home>` and `<workspace>`, and some screenshots and raw data are left out. Plans that changed later carry a one-line note at the top; the text below that note is unchanged history. Where a document and the code disagree, [design.md](../../design.md) and the code are current.

## Product and specs

- [PLAN.md](product-and-specs/PLAN.md): the integrator's buildable plan for hiring, live activity, money views and bring-your-own agents.
- [BYO-AGENT-SPEC.md](product-and-specs/BYO-AGENT-SPEC.md): the bring-your-own-agent spec: skill, key-free CLI, public read API and owner-signed requests.
- [FARMHAND-SETTINGS-SPEC.md](product-and-specs/FARMHAND-SETTINGS-SPEC.md): hiring a Farmhand: settings, baskets, validation and binding to the on-chain permit.
- [ADAPTER-EXTENSIBILITY.md](product-and-specs/ADAPTER-EXTENSIBILITY.md): how an agent can build and propose a new vault adapter, and how the owner approves it.
- [DECISION-PROVIDER-D13-ULTRA.md](product-and-specs/DECISION-PROVIDER-D13-ULTRA.md): measurements of the `liquid/d1.3-ultra` decision model and the Go provider design.
- [RANGE-ORDERS-SPEC.md](product-and-specs/RANGE-ORDERS-SPEC.md): range orders through Uniswap v3 and v4 (on hold, not shipped).
- [BLOXCHAIN-FIT.md](product-and-specs/BLOXCHAIN-FIT.md): whether the Bloxchain protocol fits Frog Farm (evaluated, not built).

## Agents and strategies

- [FARMHANDS-DESIGN-DRAFT.md](agents-and-strategies/FARMHANDS-DESIGN-DRAFT.md): the first synthesized design of what a Farmhand is and does.
- [FARMHANDS-DECISION-MODEL-SPEC.md](agents-and-strategies/FARMHANDS-DECISION-MODEL-SPEC.md): the decision engine: deterministic rules, typed model questions, verification and parking.
- [FARMHANDS-STRATEGIES.md](agents-and-strategies/FARMHANDS-STRATEGIES.md): the per-Farmhand strategy spec, v1.1.
- [studies/DETERMINISTIC-LAYER-BACKTEST.md](agents-and-strategies/studies/DETERMINISTIC-LAYER-BACKTEST.md): two-year hourly backtest of the first roster's rule layer.
- [studies/TRENCH-DIGGER-BACKTEST.md](agents-and-strategies/studies/TRENCH-DIGGER-BACKTEST.md): dip-buying variants against DCA, lump sum and random timing.
- [studies/WEATHERVANE-V2-STRATEGY.md](agents-and-strategies/studies/WEATHERVANE-V2-STRATEGY.md): the shipped Weathervane rulebook, `regime-switch-2.0.0`.
- [studies/WEATHERVANE-V2-RESULTS.md](agents-and-strategies/studies/WEATHERVANE-V2-RESULTS.md): the backtest evidence for Weathervane v2.
- [studies/RANGE-ORDERS-VS-SWAPS.md](agents-and-strategies/studies/RANGE-ORDERS-VS-SWAPS.md): quant study: should Weathervane use range orders instead of swaps?
- [studies/RANGE-ORDERS-VS-SWAPS-SECOND-STUDY.md](agents-and-strategies/studies/RANGE-ORDERS-VS-SWAPS-SECOND-STUDY.md): an independent second study of the same question (summary and limitations only).
- [studies/TOWN-CRIER-STRATEGY.md](agents-and-strategies/studies/TOWN-CRIER-STRATEGY.md): a news-driven Farmhand design; its News Gate became a shared guard.
- [studies/TOWN-CRIER-RESULTS.md](agents-and-strategies/studies/TOWN-CRIER-RESULTS.md): backtest and decision-model results for the news Farmhand.
- [studies/PULSE-READER-STRATEGY.md](agents-and-strategies/studies/PULSE-READER-STRATEGY.md): a positioning and market-structure Farmhand design (funding, open interest, basis).
- [studies/PULSE-READER-RESULTS.md](agents-and-strategies/studies/PULSE-READER-RESULTS.md): results for the positioning Farmhand, including the decision-model agreement test.
- [studies/STOCK-TRADER-STRATEGY.md](agents-and-strategies/studies/STOCK-TRADER-STRATEGY.md): a tokenized-stock Farmhand design (removed).
- [studies/STOCK-TRADER-RESULTS.md](agents-and-strategies/studies/STOCK-TRADER-RESULTS.md): results for the tokenized-stock Farmhand (removed).

## Design and UX

- [DESIGN-APPROVAL.md](design-and-ux/DESIGN-APPROVAL.md): the owner's design approval sheet of 4 December, item by item.
- [BYO-UX-AUDIT.md](design-and-ux/BYO-UX-AUDIT.md): audit of the bring-your-own-agent screens, with word counts and fixes.
- [COPY-AND-UI-REVIEW.md](design-and-ux/COPY-AND-UI-REVIEW.md): a line-by-line copy and UI review of the live site and video script.
- [FINAL-WORDING.md](design-and-ux/FINAL-WORDING.md): the final wording sheet for the site and the video scenes.
- [FIRST-RUN-FLOW-AUDIT.md](design-and-ux/FIRST-RUN-FLOW-AUDIT.md): first-run flow audit with a read-only injected wallet.
- [VIDEO-GRAPHICS-REVIEW.md](design-and-ux/VIDEO-GRAPHICS-REVIEW.md): readability review of the demo video's explainer scenes.
- [DESIGN-REVIEW-ONBOARDING-AND-VAULT.md](design-and-ux/DESIGN-REVIEW-ONBOARDING-AND-VAULT.md): design review of onboarding (PR #113) and the live vault pages (PR #104).
- [DESIGN-REVIEW-BYO-SCREENS.md](design-and-ux/DESIGN-REVIEW-BYO-SCREENS.md): design review of the bring-your-own-agent screens (PR #56).

## Reviews and QA

- [QA-LIVE.md](reviews-and-qa/QA-LIVE.md): a judge's-eye walkthrough of the live site on both testnets.
- [NEWCOMER-STORY-REVIEW.md](reviews-and-qa/NEWCOMER-STORY-REVIEW.md): does a stranger understand the product and believe it?
- [VERIFICATION.md](reviews-and-qa/VERIFICATION.md): Sourcify verification of all deployed testnet contracts.
- [PRIZE-AUDIT.md](reviews-and-qa/PRIZE-AUDIT.md): the submission checked against the Hedera and Uniswap prize requirements.
- [SUPPLY-CHAIN-AUDIT.md](reviews-and-qa/SUPPLY-CHAIN-AUDIT.md): JS, Go, Solidity toolchain and repo-posture supply-chain audit, with independent verification.
- [VAULT-V2-ADVERSARIAL-AUDIT.md](reviews-and-qa/VAULT-V2-ADVERSARIAL-AUDIT.md): adversarial fork-test audit of the range-order vault (not merged).
- [WEATHERVANE-V2-VERIFICATION.md](reviews-and-qa/WEATHERVANE-V2-VERIFICATION.md): independent re-run and verification of the Weathervane v2 study.
- [pr-reviews/](reviews-and-qa/pr-reviews/): four representative independent PR reviews made with the prompt below, including two rounds on one PR.

## Process (prompts and briefs)

- [PR-REVIEW-PROMPT.md](process/PR-REVIEW-PROMPT.md): the standing prompt for the independent, read-only PR reviewer.
- [UI-ADOPTION-BRIEF.md](process/UI-ADOPTION-BRIEF.md): the brief for porting the clickable UI prototype into the Next.js app.
- [briefs/TOWN-CRIER-BRIEF.md](process/briefs/TOWN-CRIER-BRIEF.md): the research brief for the news-driven Farmhand study.
- [briefs/PULSE-READER-BRIEF.md](process/briefs/PULSE-READER-BRIEF.md): the research brief for the positioning Farmhand study.
- [briefs/STOCK-TRADER-BRIEF.md](process/briefs/STOCK-TRADER-BRIEF.md): the research brief for the tokenized-stock Farmhand study.
