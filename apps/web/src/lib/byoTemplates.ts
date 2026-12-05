import type { Address } from "viem";
import { vaultHref } from "@/components/FarmContext";
import {
  BYO_RELEASE_SIGNED,
  HOSTED_SKILL_REPO_PATH,
  HOSTED_SKILL_SOURCE_URL,
  REPO_URL,
  isSignedByoRelease,
  repoBlobUrl,
  repoTreeUrl,
} from "@/config/repo";

export {
  BYO_RELEASE_SIGNED,
  HOSTED_SKILL_REPO_PATH,
  HOSTED_SKILL_SOURCE_URL,
  REPO_URL,
  isSignedByoRelease,
  repoBlobUrl,
  repoTreeUrl,
};

export const BYO_TEMPLATES_DIR_PATH = "examples/byo-agents";
export const BYO_TEMPLATES_README_PATH = "examples/byo-agents/README.md";
export const BYO_TEMPLATES_DIR_URL = repoTreeUrl(BYO_TEMPLATES_DIR_PATH);
export const BYO_TEMPLATES_README_URL = repoBlobUrl(BYO_TEMPLATES_README_PATH);
export const BYO_REPO_NOTE = "View on GitHub";
export const HOSTED_SKILL_PATH = "/agents/v1/0.1.0/SKILL.md";
export const HOSTED_SKILL_URL = "https://frogfarm.xyz/agents/v1/0.1.0/SKILL.md";
export const HOSTED_AGENTS_PROMPT_PATH = "/agents/v1/0.1.0/AGENTS.md";
export const HOSTED_MANIFEST_PATH = "/agents/v1/manifest.json";

export type ByoPromptHost = "claude-code" | "opencode" | "other";

export interface ByoPromptHostOption {
  readonly id: ByoPromptHost;
  readonly label: string;
  readonly hint: string;
  readonly repoDirUrl?: string;
}

export const BYO_PROMPT_HOSTS: readonly ByoPromptHostOption[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    hint: "Paste into Claude Code. It reads the skill, checks the manifest, and builds your pairing link.",
    repoDirUrl: repoTreeUrl("examples/byo-agents/claude-code"),
  },
  {
    id: "opencode",
    label: "OpenCode",
    hint: "Start with opencode --standalone so shell variables load, then paste this prompt.",
    repoDirUrl: repoTreeUrl("examples/byo-agents/opencode"),
  },
  {
    id: "other",
    label: "Other",
    hint: "Paste into Codex, Cursor, or any MCP client that can read the hosted skill.",
    repoDirUrl: BYO_TEMPLATES_DIR_URL,
  },
] as const;

export const DEFAULT_BYO_VAULT_PLACEHOLDER = "0xYourVault";

/** Builds the single copyable onboarding prompt with the user's selected vault and network filled in. */
export function buildByoAgentPrompt(opts: {
  vault?: Address;
  chainName?: string;
}): string {
  const vaultText = opts.vault ?? DEFAULT_BYO_VAULT_PLACEHOLDER;
  const networkText = opts.chainName?.trim() || "Hedera testnet";
  return `Read ${HOSTED_SKILL_URL} and set up a Frog Farm agent for my vault ${vaultText} on ${networkText}.`;
}

export interface ByoQuickStep {
  readonly step: "1" | "2" | "3";
  readonly title: string;
  readonly text: string;
}

/** The 3 simple user steps for running your own agent, honest about practice mode until signed. */
export function buildByoQuickSteps(signed: boolean = BYO_RELEASE_SIGNED): readonly ByoQuickStep[] {
  return [
    {
      step: "1",
      title: "Paste one prompt",
      text: "Send the skill prompt below with your vault and network.",
    },
    {
      step: "2",
      title: "Pair and sign limits",
      text: "Open the pairing link, check the 4 words, and sign your limits.",
    },
    signed
      ? {
          step: "3",
          title: "Practice, then go live",
          text: "Review dry-run ticks and signed check-ins, then trade live when you say so.",
        }
      : {
          step: "3",
          title: "Watch practice mode",
          text: "Review dry-run ticks and signed check-ins. Live trading opens with the signed release.",
        },
  ] as const;
}

export function protectionsHref(vault?: Address): string {
  return vault ? `${vaultHref("/vault", vault)}&tab=protections` : "/vault?tab=protections";
}

export interface TrustPillar {
  readonly id: "keys" | "limits" | "signed" | "revoke";
  readonly label: string;
  readonly detail: string;
  readonly icon: "wallet" | "shield" | "permit" | "lock";
}

export const BYO_TRUST_PILLARS: readonly TrustPillar[] = [
  {
    id: "keys",
    label: "Your keys, your vault",
    detail: "Only your owner wallet can withdraw funds or change vault rules.",
    icon: "wallet",
  },
  {
    id: "limits",
    label: "Limits enforced on-chain",
    detail: "Limits enforced on-chain; Chainlink price check on by default.",
    icon: "shield",
  },
  {
    id: "signed",
    label: "Every action signed",
    detail: "Every check-in report and permission request is cryptographically signed and checked.",
    icon: "permit",
  },
  {
    id: "revoke",
    label: "Revoke anytime",
    detail: "Stop any agent permanently in one owner transaction whenever you want.",
    icon: "lock",
  },
] as const;

export interface TemplateRepoFile {
  readonly label: string;
  readonly path: string;
  readonly role: string;
}

export interface TemplateStep {
  readonly number: "1" | "2" | "3";
  readonly title: string;
  readonly detail: string;
  readonly command?: string;
}

export interface AgentHostTemplate {
  readonly id: "opencode" | "claude-code";
  readonly name: string;
  readonly badge: string;
  readonly summary: string;
  readonly repoDir: string;
  readonly files: readonly TemplateRepoFile[];
  readonly importantNote?: {
    readonly title: string;
    readonly body: string;
  };
  readonly steps: readonly TemplateStep[];
}

export interface StrategyTemplate {
  readonly id: "news-dip-buyer" | "trend-follower" | "dca-volatility";
  readonly name: string;
  readonly reportName: string;
  readonly badge: string;
  readonly repoPath: string;
  readonly githubUrl: string;
  readonly oneLine: string;
  readonly summary: string;
  readonly cadence: string;
  readonly permissions: string;
  readonly copyCommand: string;
  readonly readyMadeCounterpart?: {
    readonly label: string;
    readonly href: string;
  };
}

export function buildHostTemplates(vault?: Address): readonly AgentHostTemplate[] {
  const vaultValue = vault ?? "0xYOUR_VAULT_ADDRESS";
  return [
    {
      id: "opencode",
      name: "OpenCode starter",
      badge: "Local MCP · Practice mode",
      summary:
        "Connects OpenCode to local frogfarm-agent with web search allowed, file edits denied, and environment placeholders instead of stored keys.",
      repoDir: "examples/byo-agents/opencode",
      files: [
        {
          label: "opencode.json",
          path: "examples/byo-agents/opencode/opencode.json",
          role: "MCP server config in practice mode",
        },
        {
          label: "AGENTS.md",
          path: "examples/byo-agents/opencode/AGENTS.md",
          role: "Safety guardrails and tick loop prompt",
        },
      ],
      importantNote: {
        title: "Start OpenCode with --standalone",
        body:
          "Run opencode --standalone for interactive sessions or opencode run --standalone for headless ticks and cron. OpenCode's background service starts before your shell exports exist, so --standalone ensures env placeholders reach frogfarm-agent.",
      },
      steps: [
        {
          number: "1",
          title: "Export shell placeholders and pick a strategy",
          detail:
            "Point to your locally built frogfarm-agent binary and vault address, then copy any strategy file to STRATEGY.md. Keep wallet key files in chmod 600 paths outside the repo.",
          command: [
            "export FROGFARM_AGENT_BIN=/path/to/frogfarm-agent",
            `export FROGFARM_VAULT=${vaultValue}`,
            "cd examples/byo-agents/opencode",
            "cp ../strategies/news-dip-buyer.md STRATEGY.md",
          ].join("\n"),
        },
        {
          number: "2",
          title: "Launch OpenCode in standalone mode",
          detail:
            "Start from the same shell so {env:...} placeholders resolve cleanly. Confirm the frogfarm MCP server connects with 11 tools.",
          command: [
            "# Interactive session",
            "opencode --standalone",
            "",
            "# Single headless tick or cron",
            'opencode run --standalone "Run one tick."',
          ].join("\n"),
        },
        {
          number: "3",
          title: "Pair in Frog Farm and run a practice tick",
          detail:
            "Ask your agent to read SKILL.md, call vault_status, and build a pairing link. Open the link in Frog Farm, match the 4-word code, sign your limits, and review practice ticks before switching --practice to --live.",
        },
      ],
    },
    {
      id: "claude-code",
      name: "Claude Code starter",
      badge: "Project .mcp.json · Practice mode",
      summary:
        "Drops a project .mcp.json and CLAUDE.md loop into Claude Code so it reads your vault, searches public market data, and signs structured reports.",
      repoDir: "examples/byo-agents/claude-code",
      files: [
        {
          label: ".mcp.json",
          path: "examples/byo-agents/claude-code/.mcp.json",
          role: "Project MCP config in practice mode",
        },
        {
          label: ".claude/settings.json",
          path: "examples/byo-agents/claude-code/.claude/settings.json",
          role: "Permission rules matching OpenCode",
        },
        {
          label: "CLAUDE.md",
          path: "examples/byo-agents/claude-code/CLAUDE.md",
          role: "Safety guardrails and tick loop prompt",
        },
      ],
      steps: [
        {
          number: "1",
          title: "Export shell placeholders and pick a strategy",
          detail:
            "Export your local binary path and vault address in the shell you launch from, then copy a strategy file to STRATEGY.md.",
          command: [
            "export FROGFARM_AGENT_BIN=/path/to/frogfarm-agent",
            `export FROGFARM_VAULT=${vaultValue}`,
            "cd examples/byo-agents/claude-code",
            "cp ../strategies/trend-follower.md STRATEGY.md",
          ].join("\n"),
        },
        {
          number: "2",
          title: "Start Claude Code and approve the frogfarm server",
          detail:
            "Claude Code fills shell variables in .mcp.json automatically and applies .claude/settings.json permission rules. Run /mcp to confirm all 11 frogfarm tools are attached.",
          command: [
            "# Interactive session",
            "claude",
            "",
            "# Single headless tick",
            'claude -p "Run one tick."',
          ].join("\n"),
        },
        {
          number: "3",
          title: "Pair in Frog Farm and test in practice mode",
          detail:
            "Ask Claude Code to read SKILL.md, check vault_status, and generate a pairing link. Sign your limits in Frog Farm, watch a few practice ticks, then edit --practice to --live yourself when ready.",
        },
      ],
    },
  ];
}

export const STRATEGY_TEMPLATES: readonly StrategyTemplate[] = [
  {
    id: "news-dip-buyer",
    name: "News-aware dip buyer",
    reportName: "news-dip-buyer",
    badge: "Dip buyer · Web search",
    repoPath: "examples/byo-agents/strategies/news-dip-buyer.md",
    githubUrl: repoBlobUrl("examples/byo-agents/strategies/news-dip-buyer.md"),
    oneLine: "Buys a 5% dip below the 7-day high when news is quiet.",
    summary:
      "Buys a 5% dip below the 7-day high when news is quiet. Holds around Fed or CPI events, major exchange hacks, and stablecoin depegs.",
    cadence: "Check hourly · at most 1 buy per 24 hours",
    permissions: "Buy-only permission, such as tUSDC to tWBTC",
    copyCommand: "cp ../strategies/news-dip-buyer.md STRATEGY.md",
    readyMadeCounterpart: {
      label: "Compare with Trench Digger",
      href: "/farmhands?farmhand=trench-digger",
    },
  },
  {
    id: "trend-follower",
    name: "Trend follower",
    reportName: "trend-follower-50d",
    badge: "50-day trend · Two-way",
    repoPath: "examples/byo-agents/strategies/trend-follower.md",
    githubUrl: repoBlobUrl("examples/byo-agents/strategies/trend-follower.md"),
    oneLine: "A simplified 50-day trend rule, not Weathervane.",
    summary:
      "A simplified 50-day trend rule, not Weathervane. Weathervane adds the News Gate, park and resume, fill-cost alert, and decision-model veto.",
    cadence: "Check daily after 00:10 UTC · 12-hour flip cooldown",
    permissions: "Buy and sell permissions for your chosen pair",
    copyCommand: "cp ../strategies/trend-follower.md STRATEGY.md",
    readyMadeCounterpart: {
      label: "See what Weathervane adds",
      href: "/configure",
    },
  },
  {
    id: "dca-volatility",
    name: "DCA with volatility sizing",
    reportName: "dca-vol-sized",
    badge: "Scheduled · Vol-sized",
    repoPath: "examples/byo-agents/strategies/dca-volatility.md",
    githubUrl: repoBlobUrl("examples/byo-agents/strategies/dca-volatility.md"),
    oneLine: "Buys every 24 hours, sizing up in calm markets and down on spikes.",
    summary:
      "Buys on a steady 24-hour schedule, scaling up to 1.5x in calm markets, 1x in normal markets, and down to 0.5x when 14-day volatility spikes.",
    cadence: "Check hourly · 1 buy every 24 hours, never catches up",
    permissions: "Buy-only permission with base step at or below your cap",
    copyCommand: "cp ../strategies/dca-volatility.md STRATEGY.md",
  },
] as const;

export const BYO_HOME_STEPS = [
  {
    step: "1",
    title: "Pair your agent",
    text: "Link OpenCode, Claude Code, or any custom runner using a 4-word check.",
  },
  {
    step: "2",
    title: "Set its limits",
    text: "Sign per-trade caps, total budget, rate windows, and expiry on-chain.",
  },
  BYO_RELEASE_SIGNED
    ? {
        step: "3",
        title: "Watch it trade",
        text: "Follow signed check-in reports and verified swaps in your vault.",
      }
    : {
        step: "3",
        title: "Watch practice mode",
        text: "Follow practice ticks and signed check-in reports in your vault.",
      },
] as const;
