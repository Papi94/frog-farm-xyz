import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { groupActivityByAction } from "@/components/ActivityList";
import { SHELL_CLEARANCE } from "@/components/AppShell";
import { CONNECT_STEPS, selectWalletConnectors } from "@/components/GameModals";
import { getChainConfig } from "@/config/chains";
import type { ActivityItem } from "./chainReads";

const hedera = getChainConfig(296)!;
const TX_HIRE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Hex;
const TX_REVOKE = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Hex;
const TX_SWAP = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as Hex;
const OWNER = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9" as Address;

function readSource(relPath: string): string {
  return readFileSync(path.resolve(process.cwd(), "src", relPath), "utf8");
}

describe("U4 audit leftovers", () => {
  it("keeps the HUD and primary navigation dock in normal flow above main so nothing overlaps tabs or bottom content (P1 + L3)", () => {
    expect(SHELL_CLEARANCE.hud.position).toBe("relative");
    expect(SHELL_CLEARANCE.dock).toEqual({
      position: "relative",
    });
    expect(SHELL_CLEARANCE.main.paddingBottom).toBe("48px");
    expect(SHELL_CLEARANCE.scrollPaddingBottom).toBe("48px");

    const shellSrc = readSource("components/AppShell.tsx");
    expect(shellSrc).toContain("style={SHELL_CLEARANCE.hud}");
    expect(shellSrc).toContain("style={SHELL_CLEARANCE.main}");
    expect(shellSrc).toContain("style={SHELL_CLEARANCE.dock}");
    expect(shellSrc).toContain("document.documentElement.style.scrollPaddingBottom = SHELL_CLEARANCE.scrollPaddingBottom");
    // Primary nav must render before <main> in normal flow so it never floats over tabs or content.
    expect(shellSrc.indexOf('aria-label="Primary navigation"')).toBeLessThan(shellSrc.indexOf('<main id="main"'));
  });

  it("shows only EIP-6963 named wallets without duplicate Injected/MetaMask and uses one step list (C7)", () => {
    const injectedFallback = { uid: "u-inj", id: "injected", name: "Injected" };
    const metaMask = { uid: "u-mm-1", id: "io.metamask", name: "MetaMask" };
    const metaMaskDup = { uid: "u-mm-2", id: "metaMaskSDK", name: "MetaMask" };
    const rabby = { uid: "u-rabby", id: "io.rabby", name: "Rabby" };

    // Drops generic Injected and deduplicates MetaMask while preserving original connector references.
    const selected = selectWalletConnectors([injectedFallback, metaMask, metaMaskDup, rabby], {
      hasLegacyInjected: true,
    });
    expect(selected.map((entry) => entry.displayName)).toEqual(["MetaMask", "Rabby"]);
    expect(selected[0].connector).toBe(metaMask);
    expect(selected[1].connector).toBe(rabby);

    // Without EIP-6963 wallets or a legacy provider, offers zero broken Injected buttons.
    expect(selectWalletConnectors([injectedFallback], { hasLegacyInjected: false })).toEqual([]);

    // With only a legacy window.ethereum provider, labels it "Browser wallet" instead of "Injected".
    const legacy = selectWalletConnectors([injectedFallback], { hasLegacyInjected: true });
    expect(legacy).toHaveLength(1);
    expect(legacy[0].displayName).toBe("Browser wallet");
    expect(legacy[0].connector).toBe(injectedFallback);

    expect(CONNECT_STEPS).toEqual(["Connect wallet", "Create vault", "Deposit funds", "Add an agent and sign its limits"]);

    const modalSrc = readSource("components/GameModals.tsx");
    expect(modalSrc).toContain("Connect your wallet");
    expect(modalSrc).toContain("<legend>Network</legend>");
    expect(modalSrc).toContain("Vaults available");
    expect(modalSrc).not.toContain("Pick up your keys");
    expect(modalSrc).not.toContain("Choose your world");
    expect(modalSrc).not.toContain("Live factory ready");

    const connectSrc = readSource("screens/ConnectScreen.tsx");
    expect(connectSrc).toContain("selectWalletConnectors");
    expect(connectSrc).toContain("ConnectStepsBar");
    expect(connectSrc).not.toContain("Injected browser wallets");
  });

  it("replaces THE SELECTED FIELD placeholder headings with YOUR VAULT across Revoke, Withdraw, and Configure (P5)", () => {
    for (const rel of [
      "screens/RevokeScreen.tsx",
      "screens/WithdrawScreen.tsx",
      "screens/ConfigureScreen.tsx",
    ]) {
      const src = readSource(rel);
      expect(src, `${rel} should not render FieldPlaque`).not.toContain("<FieldPlaque");
      expect(src, `${rel} should not contain THE SELECTED FIELD`).not.toContain("THE SELECTED FIELD");
      expect(src, `${rel} should display YOUR VAULT`).toContain("YOUR VAULT");
    }
  });

  it("shows the prominent withdraw warning paired with Stop Farmhand first (P7)", () => {
    const withdrawSrc = readSource("screens/WithdrawScreen.tsx");
    expect(withdrawSrc).toContain("Withdrawing does not revoke permissions.");
    expect(withdrawSrc).toContain("Stop your Farmhand first if you want it to stop trading.");
    const warningIndex = withdrawSrc.indexOf("Withdrawing does not revoke permissions.");
    const columnsIndex = withdrawSrc.indexOf('className="flow-two-columns"');
    expect(warningIndex).toBeGreaterThan(-1);
    expect(columnsIndex).toBeGreaterThan(-1);
    expect(warningIndex).toBeLessThan(columnsIndex);
  });

  it("groups multi-event hire and revoke transactions into single user actions with raw events tucked inside", () => {
    const tokenIn = hedera.tokens[0].address;
    const tokenOut = hedera.tokens[1].address;
    const adapter = hedera.adapters[0].address;
    const feed = hedera.feeds[0].address;

    const items: ActivityItem[] = [
      {
        kind: "Executed",
        blockNumber: 200n,
        logIndex: 0,
        transactionHash: TX_SWAP,
        args: {
          grantId: 1n,
          operator: hedera.farmhandOperator!,
          tokenIn,
          tokenOut,
          amountIn: 10_000_000n,
          amountOut: 15_000n,
          minAmountOut: 14_500n,
        },
      },
      {
        kind: "GrantRevoked",
        blockNumber: 150n,
        logIndex: 0,
        transactionHash: TX_REVOKE,
        args: { grantId: 1n },
      },
      {
        kind: "GrantRevoked",
        blockNumber: 150n,
        logIndex: 1,
        transactionHash: TX_REVOKE,
        args: { grantId: 2n },
      },
      {
        kind: "AdapterSet",
        blockNumber: 100n,
        logIndex: 0,
        transactionHash: TX_HIRE,
        args: { adapter, enabled: true },
      },
      {
        kind: "TokenSet",
        blockNumber: 100n,
        logIndex: 1,
        transactionHash: TX_HIRE,
        args: { token: tokenIn, allowed: true, oracleCheckDisabled: false, feed, maxSpreadBps: 100, maxStaleness: 90_000 },
      },
      {
        kind: "GrantCreated",
        blockNumber: 100n,
        logIndex: 2,
        transactionHash: TX_HIRE,
        args: {
          grantId: 1n,
          operator: hedera.farmhandOperator!,
          tokenIn,
          tokenOut,
          maxAmountPerTrade: 50_000_000n,
          totalBudget: 200_000_000n,
          expiry: 1_900_000_000n,
        },
      },
      {
        kind: "GrantRateLimitSet",
        blockNumber: 100n,
        logIndex: 3,
        transactionHash: TX_HIRE,
        args: { grantId: 1n, maxExecutionsPerWindow: 4, windowSeconds: 21_600 },
      },
      {
        kind: "Withdrawn",
        blockNumber: 90n,
        logIndex: 0,
        transactionHash: null,
        args: { token: tokenIn, to: OWNER, amount: 5_000_000n },
      },
    ];

    const meta = (addr: Address) => {
      const found = hedera.tokens.find((t) => t.address.toLowerCase() === addr.toLowerCase());
      return { symbol: found?.symbol ?? "TOK", decimals: found?.decimals ?? 6 };
    };

    const grouped = groupActivityByAction(items, meta);
    expect(grouped).toHaveLength(4);
    expect(grouped[0].items).toHaveLength(1);
    expect(grouped[0].summary.label).toBe("Executed");
    expect(grouped[1].items).toHaveLength(2);
    expect(grouped[1].summary.title).toBe("You stopped 2 permissions");
    expect(grouped[2].items).toHaveLength(4);
    expect(grouped[2].summary.title).toBe("You set permissions · 1 permission");
    expect(grouped[2].summary.summary).toContain("tUSDC to tWBTC");
    expect(grouped[3].items).toHaveLength(1);
  });
});
