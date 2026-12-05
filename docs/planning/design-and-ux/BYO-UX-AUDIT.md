# Bring-your-own-agent UX audit (lead, 2026-12-05)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.

Owner direction: keep the look of the new BYO screens, but cut the words. No walls of text, easy for the user. Assume the repo is public at release, so every file and template link goes straight to GitHub.

Measured on frogfarm.xyz at main 7d1d5d3 (1440 px): /agents has 871 words, /agents/templates has 931 words and 7 code blocks, /docs/bring-your-own-agent has 737 words with 3 paragraphs over 35 words and 0 repo links. Screenshots: <tmp>/byo-audit_agents_.png, <tmp>/byo-audit_agents_templates_.png, <tmp>/byo-audit_docs_bring-your-own-agent_.png.

## What we found

### Navigation
1. The Agents sub-nav has 5 tabs: Your agents, Pair an agent, Templates, Agent requests, Ready-made agents. "Pair an agent" is a step, not a place: without a pairing link the page is empty (110 words). Users only arrive there from a link their agent made.
2. The /agents hero repeats the sub-nav as 4 link tiles (Pair your agent, Starter templates, Agent requests, Ready-made agents), directly under a 3-step row that says almost the same thing.
3. "Pair your agent" appears as a call to action 3 times on /agents, plus in the tabs.

### Repetition
4. /agents has two "Bring your own agent" cards with the same Pepe art: the hero ("Your agent can read anything…") and a second full card further down with its own 3 steps, a networks grid, setup tabs with a JSON config, the fine print and the liability notice.
5. The liability notice appears in full on /agents and again on /agents/templates; the "Every agent trades inside limits you control" strip closes both pages.
6. The 4-network grid with chain IDs, which already lives on /connect and in Settings, sits inside the BYO card.

### Setup instructions are too heavy
7. The setup asks the user to do the agent's job: export shell variables, edit opencode.json, launch with `--standalone`, copy strategy files, chmod key files. There are 7 code blocks and a warning paragraph about OpenCode's background service.
8. The hosted skill already does all of this (SKILL.md sections 2 to 6: verify the signed manifest, build frogfarm-agent from the pinned commit by cloning the public repo, register the local MCP server in practice mode, show the wallet notice, build the pairing link). Once the repo is public, the user's real steps are:
   1. Paste one prompt into Claude Code, OpenCode or any agent: "Read https://frogfarm.xyz/agents/v1/0.1.0/SKILL.md and set up a Frog Farm agent for my vault 0x… on Hedera testnet."
   2. Open the pairing link the agent gives you, check that the 4 words match, and sign the limits.
   3. Watch it in practice mode, then let it trade.
9. Template file paths are shown as copyable chips ("examples/byo-agents/opencode/opencode.json … Available in the repo"), and none of them is a link.

### Docs page
10. /docs/bring-your-own-agent repeats the app's content in long paragraphs and has no links to the templates on GitHub.

## Direction for the refine (design lead)

- **One simple path.** Lead with the 3 steps above. Step 1 is a single copyable prompt with the selected vault and network filled in (placeholder when no vault is selected), plus host tabs (Claude Code, OpenCode, other) that only change one short line. Verify the prompt and steps against SKILL.md and examples/byo-agents/README.md, and promise nothing the skill doesn't do.
- **Everything else goes behind "Manual setup".** MCP JSON, env exports, `--standalone`, strategy file copying. Put it in one disclosure per host, or link to the README on GitHub for it.
- **Repo links.** Every template, strategy and README reference is a real link to `https://github.com/Papi94/frog-farm-xyz/tree/main/...` (folders) or `/blob/main/...` (files), from one constant, e.g. `REPO_URL` in config, so it changes in one place. The hosted skill stays the hosted pinned URL (agents fetch it; it carries checksums), with a small "view source on GitHub" link next to it.
- **Navigation.** Agents tabs: Overview, Set up, Requests (with a count badge when there are any), Ready-made. Drop "Pair an agent" from the tabs; the pairing route stays for links from agents.
- **/agents overview.** One BYO card, not two. Drop the 4 link tiles that duplicate the tabs. Drop the networks grid, or reduce it to one line ("Live on Hedera testnet and Base Sepolia").
- **Templates page.** Becomes the "Set up" page: the 3 steps, then the 3 strategies as compact cards with "View on GitHub" and a one-line description each; the cadence and permissions details go behind a disclosure.
- **Safety notice.** Keep it, because the no-liability wording is required, but show it once, at the pairing step, as two short lines with "Read the full notice" expanding to the full text. The pairing screen still shows it before signing.
- **Docs.** /docs/bring-your-own-agent mirrors the same 3 steps in short lines and links to GitHub for the templates and to the skill.
- **Copy rules.** Short sentences, one idea per line, no parentheses, no em dashes, no AI hype. The design stays as it is: same cards, art and tokens.
- **Target.** Each of /agents and the set-up page under about 350 visible words before any disclosure is opened, and at most 1 code block visible by default: the prompt.
