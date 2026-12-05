"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useConnection, useDisconnect, useSwitchChain } from "wagmi";
import { art } from "@/art/manifest";
import { chainConfigs, getChainConfig, type ChainConfig } from "@/config/chains";
import { configWarnings } from "@/config/env";
import { findScreens } from "@/config/routes";
import type { SupportedChainId } from "@/config/wagmi";
import { shortAddress } from "@/lib/format";
import { useLocalStorage } from "@/lib/hooks";
import { onboardCopy } from "@/lib/onboarding";
import { useOpenDialogCount } from "@/lib/openDialogs";
import { renderPlanCatalogLine } from "@/lib/reports/catalog";
import {
  isTestFundsAvailable,
  isTestFundsDismissed,
  markTestFundsDismissed,
  shouldAutoOpenTestFundsModal,
  useTestnetWalletFunds,
} from "@/lib/walletFunds";
import { useFarm, useFarmVaults, vaultHref } from "./FarmContext";
import { ConnectWalletModal, FenceRulesModal, PlantFarmModal } from "./GameModals";
import { Icon } from "./icons";
import { usePendingRequests } from "./PendingRequestsContext";
import { SpotArt } from "./SpotArt";
import { TEST_FUNDS_DIALOG_KIND, TestFundsModalView } from "./TestFundsModal";
import { AddressText, Kv, Modal, Notice, Status } from "./ui";
import { useWalletSessionContext } from "./WalletSessionContext";
import { WalletSignInControl } from "./WalletSignInControl";
import type { WalletSessionState } from "@/lib/auth/session";
import type { RequestsBadgeSummary } from "@/lib/indexer/proposals";

const WORLD_ROUTES = new Set(["/", "/farm"]);
const ALWAYS_OPEN_ROUTES = new Set([
  "/",
  "/farm",
  "/agents",
  "/agents/pair",
  "/agents/templates",
  "/inbox",
  "/farmhands",
  "/configure",
  "/connect",
  "/settings",
  "/faucet",
]);

/** True when a route stays reachable before connecting a wallet or on undeployed chains. */
export function isAlwaysOpenRoute(route: string): boolean {
  return ALWAYS_OPEN_ROUTES.has(normalizeRoutePath(route));
}

export interface PrimaryNavItem {
  readonly href: string;
  readonly label: string;
  readonly title: string;
  readonly icon: string;
  readonly active: boolean;
  readonly always: boolean;
}

/** Builds the primary navigation bar items in story order: Home, Vault, Agents, Hire, Docs. */
export function buildPrimaryNavItems(
  route: string,
  hasFactory: boolean,
  activeVault?: `0x${string}`,
): PrimaryNavItem[] {
  const isDocsRoute = route === "/docs" || route.startsWith("/docs/");
  const isAgentsRoute =
    route === "/agents" ||
    route.startsWith("/agents/") ||
    route === "/inbox" ||
    route === "/farmhands" ||
    route === "/configure";

  const items: PrimaryNavItem[] = [
    {
      href: "/",
      label: "Home",
      title: "Your vaults and balances. Each vault is your own smart contract.",
      icon: "field",
      active: route === "/" || route === "/farm",
      always: true,
    },
    {
      href: vaultHref("/vault", activeVault),
      label: "Vault",
      title: "Deposit tokens, check balances, protections, and permissions. Only you can withdraw.",
      icon: "barn",
      active: route === "/vault" || route === "/deploy" || route === "/withdraw" || route === "/activity",
      always: false,
    },
    {
      href: vaultHref("/agents", activeVault),
      label: "Agents",
      title: "Bring your own agent, starter templates, pairing, agent requests and Farmhands.",
      icon: "farmer",
      active: isAgentsRoute,
      always: true,
    },
    {
      href: vaultHref("/permissions", activeVault),
      label: "Hire",
      title: "Hire a Farmhand and sign its limits: how much, how often and until when.",
      icon: "permit",
      active: route === "/permissions" || route === "/revoke",
      always: false,
    },
    {
      href: "/docs",
      label: "Docs",
      title: "Help and plain-English guides to vaults, agents, permissions, and the price check.",
      icon: "book",
      active: isDocsRoute,
      always: true,
    },
  ];
  return items.filter((item) => hasFactory || item.always);
}

/**
 * Shell clearance contract (P1 + L3): keeps the top bar and primary navigation in normal flow
 * directly above main so navigation never floats over tabs, cards, warnings, or error messages
 * at any viewport height or scroll position.
 */
export const SHELL_CLEARANCE = {
  scrollPaddingBottom: "48px",
  hud: { position: "relative" as const },
  dock: { position: "relative" as const },
  main: { paddingBottom: "48px" },
};

/** Pure Requests badge rendered on the Agents primary navigation slot. */
export function AgentsRequestsBadge({
  summary,
  inboxHref,
  onNavigate,
  onOpenSignIn,
  canPromptSignIn = false,
}: {
  summary: RequestsBadgeSummary;
  inboxHref: string;
  onNavigate?: () => void;
  onOpenSignIn?: () => void;
  canPromptSignIn?: boolean;
}) {
  if (summary.kind === "none") return null;

  if (summary.kind === "count") {
    const noun = summary.count === 1 && !summary.truncated ? "request" : "requests";
    return (
      <Link
        href={inboxHref}
        onClick={onNavigate}
        className="ff-nav-requests-badge ff-nav-requests-badge--count"
        data-requests-badge="count"
        aria-label={`Requests: ${summary.label} pending`}
        title={`${summary.label} pending agent ${noun}`}
      >
        <span className="ff-nav-requests-word">Requests</span>
        <span className="ff-nav-requests-num">{summary.label}</span>
      </Link>
    );
  }

  if (canPromptSignIn && onOpenSignIn) {
    return (
      <button
        type="button"
        onClick={onOpenSignIn}
        className="ff-nav-requests-badge ff-nav-requests-badge--gated"
        data-requests-badge="gated"
        title="Sign in with your wallet to check pending agent requests"
      >
        <Icon name="lock" />
        <span>Sign in to see requests</span>
      </button>
    );
  }

  return (
    <Link
      href={inboxHref}
      onClick={onNavigate}
      className="ff-nav-requests-badge ff-nav-requests-badge--gated"
      data-requests-badge="gated"
      title="Open Agent requests to check sign-in status"
    >
      <Icon name="lock" />
      <span>Sign in to see requests</span>
    </Link>
  );
}

/** Strips trailing slashes (from static export `trailingSlash: true`) while preserving `"/"`. */
export type VaultPillAction = "rules" | "create" | "list";

/**
 * What the header vault pill does. Before we know the wallet's vaults it opens the vault rules; once known, it opens
 * the create dialog when there are none and the vault list when there are some.
 */
export function vaultPillAction(input: { account?: string; factoryDeployed: boolean; vaultsKnown: boolean; vaultCount: number }): VaultPillAction {
  if (!input.account || !input.factoryDeployed || !input.vaultsKnown) return "rules";
  return input.vaultCount === 0 ? "create" : "list";
}

export function normalizeRoutePath(pathname: string | null | undefined): string {
  if (!pathname || pathname === "/") return "/";
  return pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const route = normalizeRoutePath(pathname);
  const [shedOpen, setShedOpen] = useState(false);
  const [search, setSearch] = useState(false);
  const [boundary, setBoundary] = useState(false);
  const [plantOpen, setPlantOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [walletOpen, setWalletOpen] = useState(false);
  const [manualTestFundsScope, setManualTestFundsScope] = useState<string | null>(null);
  const [dismissedTestFundsScopes, setDismissedTestFundsScopes] = useState<Record<string, boolean>>({});
  const [compact] = useLocalStorage("frogfarm:pref:compact");
  const [reduceMotion] = useLocalStorage("frogfarm:pref:motion");
  const { config, walletChainId, account, pickChain, selectedVault } = useFarm();
  const { isConnected } = useConnection();
  const { list, owned, checkingRemembered } = useFarmVaults();
  const walletFunds = useTestnetWalletFunds(config, account);
  const { summary: requestsSummary } = usePendingRequests();
  const walletSession = useWalletSessionContext();
  const { mutate: switchChain } = useSwitchChain();
  const shedRef = useRef<HTMLDivElement>(null);

  const isWorldStage = WORLD_ROUTES.has(route);
  const isDocsRoute = route === "/docs" || route.startsWith("/docs/");
  const worldBackdrop = isWorldStage ? art.farmWorldBgHome : art.farmWorldBg;
  const showScreen = Boolean(config.factory) || ALWAYS_OPEN_ROUTES.has(route) || isDocsRoute;
  const activeVault =
    (selectedVault && list.some((entry) => entry.vault.toLowerCase() === selectedVault.toLowerCase())
      ? selectedVault
      : undefined) ??
    list[0]?.vault ??
    selectedVault;
  const liveChains = chainConfigs.filter((c) => Boolean(c.factory));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearch(true);
      } else if (e.key === "Escape") {
        setShedOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!shedOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (shedRef.current && !shedRef.current.contains(e.target as Node)) {
        setShedOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [shedOpen]);

  useEffect(() => {
    document.body.classList.toggle("compact", compact === "true");
    document.body.classList.toggle("reduce-motion", reduceMotion === "true");
  }, [compact, reduceMotion]);

  useEffect(() => {
    const prev = document.documentElement.style.scrollPaddingBottom;
    document.documentElement.style.scrollPaddingBottom = SHELL_CLEARANCE.scrollPaddingBottom;
    return () => {
      document.documentElement.style.scrollPaddingBottom = prev;
    };
  }, []);

  const closeSearch = useCallback(() => setSearch(false), [setSearch]);
  const closeShed = useCallback(() => setShedOpen(false), [setShedOpen]);

  // Any other open dialog, including ones owned by screens such as PlantFarmModal, holds auto-open until it closes.
  const otherDialogsOpen = useOpenDialogCount(TEST_FUNDS_DIALOG_KIND) > 0;
  const testFundsScope = account && walletFunds.eligible ? `${config.id}:${account.toLowerCase()}` : null;
  const testFundsDismissed = Boolean(
    testFundsScope && (dismissedTestFundsScopes[testFundsScope] || isTestFundsDismissed(config.id, account)),
  );
  const testFundsAutoOpen = shouldAutoOpenTestFundsModal({
    config,
    account,
    evaluation: walletFunds.evaluation,
    dismissed: testFundsDismissed,
    route,
    otherDialogOpen: connectOpen || walletOpen || search || boundary || otherDialogsOpen,
  });
  const testFundsOpen = Boolean(testFundsScope && (manualTestFundsScope === testFundsScope || testFundsAutoOpen));

  const refetchWalletFunds = walletFunds.refetch;

  const openTestFunds = useCallback(() => {
    if (!testFundsScope) return;
    setManualTestFundsScope(testFundsScope);
    void refetchWalletFunds();
  }, [testFundsScope, refetchWalletFunds]);

  const closeTestFunds = useCallback(() => {
    if (account && walletFunds.eligible) {
      markTestFundsDismissed(config.id, account);
    }
    if (testFundsScope) {
      setDismissedTestFundsScopes((prev) => (prev[testFundsScope] ? prev : { ...prev, [testFundsScope]: true }));
    }
    setManualTestFundsScope(null);
  }, [account, config.id, testFundsScope, walletFunds.eligible]);

  const handleTestFundsClaimed = useCallback(() => {
    if (testFundsScope) {
      setManualTestFundsScope(testFundsScope);
    }
    void refetchWalletFunds();
  }, [testFundsScope, refetchWalletFunds]);

  const switchToChain = (id: number) => {
    pickChain(id);
    if (isConnected && chainConfigs.find((c) => c.id === id)?.factory) {
      switchChain({ chainId: id as SupportedChainId });
    }
  };

  const dockItems = buildPrimaryNavItems(route, Boolean(config.factory), activeVault);
  const requestsInboxHref = vaultHref("/inbox", activeVault);
  const canPromptSignInFromNav =
    walletSession.state.status === "signed-out" ||
    walletSession.state.status === "other-account" ||
    walletSession.state.status === "error";

  const shedActive = ["/adapters", "/settings", "/connect"].includes(route);
  const farmsReady = owned.isSuccess && !checkingRemembered;
  const pillAction = vaultPillAction({
    account,
    factoryDeployed: Boolean(config.factory),
    vaultsKnown: farmsReady && owned.data?.partial !== true,
    vaultCount: list.length,
  });

  return (
    <div className="game-shell" data-stage={isWorldStage ? "world" : "folio"}>
      <a href="#main" className="skip-link">
        Skip to content
      </a>

      {/* Illustrated farmstead backdrop: shows Farmhand scene on Home, calm meadow on secondary screens */}
      <div className="game-world-backdrop" aria-hidden="true">
        {/* eslint-disable-next-line @next/next/no-img-element -- pre-optimised full-bleed world backdrop */}
        <img src={worldBackdrop.src} alt="" width={worldBackdrop.width} height={worldBackdrop.height} fetchPriority="high" />
        <div className="game-world-wash" />
      </div>

      {/* Top carved-wood HUD in normal flow so pills never overlap scrolled content */}
      <header className="game-hud" aria-label="Frog Farm controls" style={SHELL_CLEARANCE.hud}>
        <div className="game-hud-left">
          <Link href="/" className="game-crest" aria-label="Frog Farm home">
            <span className="game-crest-medallion">
              {/* eslint-disable-next-line @next/next/no-img-element -- 128px avatar medallion */}
              <img src={art.blueChipAvatar.src} alt="" width={44} height={44} />
            </span>
            <span className="game-crest-wordmark">Frog Farm</span>
          </Link>

          <button
            type="button"
            className="game-status-pill"
            onClick={() => {
              if (pillAction === "create") setPlantOpen(true);
              else if (pillAction === "list") router.push(vaultHref("/", selectedVault));
              else setBoundary(true);
            }}
            title={
              pillAction === "create"
                ? onboardCopy("vault-pill-none")
                : pillAction === "list"
                  ? onboardCopy("vault-pill-list")
                  : "View the on-chain vault rules"
            }
          >
            <Icon name="shield" />
            <span>
              {!account
                ? "Only you can withdraw"
                : !config.factory
                  ? `${config.name} · Not deployed yet`
                  : !farmsReady
                    ? `Checking ${config.name}…`
                    : `${list.length} ${list.length === 1 ? "vault" : "vaults"} · ${config.name}`}
            </span>
          </button>
        </div>

        <div className="game-hud-right">
          <ChainSignpost />
          <WalletSignInControl />
          <WalletKeyring
            onOpenConnect={() => setConnectOpen(true)}
            onOpenWallet={() => setWalletOpen(true)}
            secondary={pageLeadsWithConnect(route)}
          />
          <button
            type="button"
            className="game-compass-btn"
            aria-label="Find a screen. Command or Control K"
            title="Jump anywhere · ⌘K"
            onClick={() => setSearch(true)}
          >
            <Icon name="search" />
            <kbd>⌘K</kbd>
          </button>
        </div>
      </header>

      {/* Primary carved-timber navigation in normal flow directly below the top HUD so it never overlaps page content */}
      <nav className="game-dock-wrap" aria-label="Primary navigation" style={SHELL_CLEARANCE.dock}>
        <div className={`game-dock${requestsSummary.kind === "sign-in-required" ? " has-gated-requests" : ""}`}>
          {dockItems.map((item) =>
            item.label === "Agents" ? (
              <div key={item.label} className="game-dock-agents-slot">
                <Link
                  href={item.href}
                  onClick={closeShed}
                  title={item.title}
                  className={`game-dock-item ${item.active ? "is-active" : ""}`}
                  aria-current={item.active ? "page" : undefined}
                >
                  <span className="game-dock-icon" aria-hidden="true">
                    <Icon name={item.icon} />
                  </span>
                  <span className="game-dock-label">{item.label}</span>
                </Link>
                <AgentsRequestsBadge
                  summary={requestsSummary}
                  inboxHref={requestsInboxHref}
                  onNavigate={closeShed}
                  canPromptSignIn={canPromptSignInFromNav}
                  onOpenSignIn={() => {
                    closeShed();
                    walletSession.openModal();
                  }}
                />
              </div>
            ) : (
              <Link
                key={item.label}
                href={item.href}
                onClick={closeShed}
                title={item.title}
                className={`game-dock-item ${item.active ? "is-active" : ""}`}
                aria-current={item.active ? "page" : undefined}
              >
                <span className="game-dock-icon" aria-hidden="true">
                  <Icon name={item.icon} />
                </span>
                <span className="game-dock-label">{item.label}</span>
              </Link>
            ),
          )}

          <div className="game-shed-anchor" ref={shedRef}>
            <button
              type="button"
              className={`game-dock-item ${shedOpen || shedActive ? "is-active" : ""}`}
              aria-expanded={shedOpen}
              aria-label="Settings and tools"
              title="Settings and tools: create vault, withdraw, activity, revoke, swap adapters, and networks"
              onClick={() => setShedOpen((v) => !v)}
            >
              <span className="game-dock-icon" aria-hidden="true">
                <Icon name="tools" />
              </span>
              <span className="game-dock-label">Settings</span>
            </button>

            {shedOpen && (
              <nav className="game-shed-menu" aria-label="Settings menu">
                <p className="game-shed-heading">
                  Settings
                </p>
                {config.factory && (
                  <>
                    <Link href="/deploy" onClick={closeShed} className="game-shed-link">
                      <Icon name="sprout" />
                      <span>
                        <strong>Create vault</strong>
                        <small>Deploy a new vault or add an existing vault</small>
                      </span>
                    </Link>
                    <Link href={vaultHref("/withdraw", activeVault)} onClick={closeShed} className="game-shed-link">
                      <Icon name="crate" />
                      <span>
                        <strong>Withdraw funds</strong>
                        <small>Move tokens from your vault to your wallet</small>
                      </span>
                    </Link>
                    <Link href={vaultHref("/activity", activeVault)} onClick={closeShed} className="game-shed-link">
                      <Icon name="journal" />
                      <span>
                        <strong>Activity</strong>
                        <small>Verified on-chain trades, deposits, and permission changes</small>
                      </span>
                    </Link>
                    <Link href={vaultHref("/revoke", activeVault)} onClick={closeShed} className="game-shed-link">
                      <Icon name="gate" />
                      <span>
                        <strong>Revoke permissions</strong>
                        <small>Stop a Farmhand permanently on-chain</small>
                      </span>
                    </Link>
                    <Link href={vaultHref("/adapters", activeVault)} onClick={closeShed} className="game-shed-link">
                      <Icon name="tools" />
                      <span>
                        <strong>Swap adapters</strong>
                        <small>DEX routers and route rules</small>
                      </span>
                    </Link>
                  </>
                )}
                <button
                  type="button"
                  className="game-shed-link"
                  onClick={() => {
                    closeShed();
                    setBoundary(true);
                  }}
                >
                  <Icon name="shield" />
                  <span>
                    <strong>Vault rules &amp; Price check</strong>
                    <small>How your vault enforces on-chain limits</small>
                  </span>
                </button>
                <Link href="/docs" onClick={closeShed} className="game-shed-link">
                  <Icon name="journal" />
                  <span>
                    <strong>Docs</strong>
                    <small>How vaults, Farmhands, and permissions work</small>
                  </span>
                </Link>
                <Link href="/settings" onClick={closeShed} className="game-shed-link">
                  <Icon name="settings" />
                  <span>
                    <strong>Settings &amp; networks</strong>
                    <small>Display preferences &amp; chain deployments</small>
                  </span>
                </Link>
              </nav>
            )}
          </div>
        </div>
      </nav>

      {/* Main stage: open meadow on Home, warm stitched-parchment Field Folio on secondary screens */}
      <main id="main" className={isWorldStage ? "game-stage-world" : "game-stage-folio"} tabIndex={-1} style={SHELL_CLEARANCE.main}>
        {(configWarnings.length > 0 || (config.factory && account && walletChainId !== undefined && walletChainId !== config.id)) && (
          <div className="game-alerts">
            {configWarnings.length > 0 && (
              <Notice kind="warning">
                <strong>Configuration.</strong> {configWarnings.join(" ")}
              </Notice>
            )}
            {config.factory && account && walletChainId !== undefined && walletChainId !== config.id && (
              <Notice kind="info">
                <div className="game-alert-row">
                  <span>Your wallet is on another network. Switch it to {config.name} before signing.</span>
                  <button
                    type="button"
                    className="game-btn game-btn-wood game-btn-sm"
                    onClick={() => switchChain({ chainId: config.id as SupportedChainId })}
                  >
                    Switch wallet to {config.name}
                  </button>
                </div>
              </Notice>
            )}
          </div>
        )}

        <div className={isWorldStage ? "game-world-inner" : "game-folio-sheet"}>
          {showScreen ? (
            <Suspense fallback={<p className="muted">Loading Frog Farm…</p>}>{children}</Suspense>
          ) : (
            <section className="game-undeployed-gate" aria-labelledby="undeployed-title">
              <SpotArt asset={art.fieldRest} className="game-undeployed-art" />
              <h1 id="undeployed-title">Not deployed on {config.name} yet</h1>
              <p className="muted">
                Frog Farm is not live on {config.name} yet. Switch to a live testnet to create a vault and try real on-chain permissions.
              </p>
              <div className="game-inline-switches">
                {liveChains.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className="game-btn game-btn-gold"
                    onClick={() => switchToChain(c.id)}
                  >
                    Use {c.name}
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      </main>

      {search && <ScreenSearch onClose={closeSearch} />}
      {connectOpen && <ConnectWalletModal onClose={() => setConnectOpen(false)} />}
      {walletOpen && account && (
        <WalletDetailsModal
          onClose={() => setWalletOpen(false)}
          onOpenTestFunds={() => {
            setWalletOpen(false);
            openTestFunds();
          }}
        />
      )}
      {boundary && <FenceRulesModal onClose={() => setBoundary(false)} />}
      {plantOpen && (
        <PlantFarmModal
          onClose={() => setPlantOpen(false)}
          onConnect={() => {
            setPlantOpen(false);
            setConnectOpen(true);
          }}
          onPlanted={(vault) => router.push(vaultHref("/", vault))}
        />
      )}
      {testFundsOpen && (
        <TestFundsModalView
          config={config}
          account={account}
          evaluation={walletFunds.evaluation}
          nativeBalance={walletFunds.nativeBalance}
          tokenBalances={walletFunds.tokenBalances}
          checkingBalances={walletFunds.isFetching}
          onRecheckBalances={() => void walletFunds.refetch()}
          onClaimed={handleTestFundsClaimed}
          onClose={closeTestFunds}
          onCreateVault={
            pillAction === "create"
              ? () => {
                  closeTestFunds();
                  setPlantOpen(true);
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

function ChainSignpost() {
  const { config, pickChain } = useFarm();
  const { isConnected } = useConnection();
  const { mutate: switchChain, isPending } = useSwitchChain();
  const live = Boolean(config.factory);

  return (
    <label className="game-chain-pill" title={live ? `${config.name} · live` : `${config.name} · not deployed yet`}>
      <span className="sr-only">Network</span>
      <span className={`game-chain-dot ${live ? "is-live" : "is-pending"}`} aria-hidden="true" />
      <select
        value={config.id}
        disabled={isPending}
        onChange={(e) => {
          const id = Number(e.target.value);
          pickChain(id);
          if (isConnected && chainConfigs.find((chain) => chain.id === id)?.factory) {
            switchChain({ chainId: id as SupportedChainId });
          }
        }}
      >
        {chainConfigs.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Session section inside the wallet modal, handling signed-in, other-account, signing-in, signed-out, and error states explicitly. */
export function WalletDialogSessionSection({
  state,
  onOpenSignIn,
  onSignOut,
}: {
  state: WalletSessionState;
  onOpenSignIn: () => void;
  onSignOut: (everywhere?: boolean) => void;
}) {
  if (
    state.status === "unavailable" ||
    state.status === "disconnected" ||
    state.status === "checking"
  ) {
    return null;
  }

  const badge =
    state.status === "signed-in"
      ? ({ label: "Signed in", kind: "success" } as const)
      : state.status === "other-account"
        ? ({ label: "Different wallet", kind: "warning" } as const)
        : state.status === "signing-in"
          ? ({ label: "Signing in…", kind: "info" } as const)
          : ({ label: "Signed out", kind: "neutral" } as const);

  return (
    <div className="ff-signin-wallet-section">
      <div className="ff-signin-wallet-head">
        <strong>Private agent details</strong>
        <Status label={badge.label} kind={badge.kind} />
      </div>

      {state.status === "signed-in" ? (
        <div className="actions">
          <button
            type="button"
            className="game-btn game-btn-wood game-btn-sm"
            onClick={() => onSignOut(false)}
          >
            Sign out
          </button>
          <button
            type="button"
            className="game-btn game-btn-parchment game-btn-sm"
            onClick={() => onSignOut(true)}
          >
            Sign out everywhere
          </button>
        </div>
      ) : state.status === "other-account" ? (
        <>
          <p className="small muted">
            Currently signed in as <span className="mono">{shortAddress(state.address)}</span>. Sign in with the connected wallet to view its private details.
          </p>
          <div className="actions">
            <button
              type="button"
              className="game-btn game-btn-gold game-btn-sm"
              onClick={onOpenSignIn}
            >
              <Icon name="lock" /> Switch sign-in
            </button>
          </div>
        </>
      ) : state.status === "signing-in" ? (
        <div className="actions">
          <button
            type="button"
            className="game-btn game-btn-gold game-btn-sm"
            disabled
          >
            <Icon name="lock" /> Signing in…
          </button>
        </div>
      ) : (
        <>
          {state.status === "error" && <p className="small muted">{state.message}</p>}
          <div className="actions">
            <button
              type="button"
              className="game-btn game-btn-gold game-btn-sm"
              onClick={onOpenSignIn}
            >
              <Icon name="lock" /> Sign in
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** Testnet-only faucet trigger inside the connected-wallet menu at the top right. Never renders on mainnets. */
export function WalletDialogTestFundsSection({
  config,
  onOpenTestFunds,
}: {
  config: ChainConfig;
  onOpenTestFunds: () => void;
}) {
  if (!isTestFundsAvailable(config)) return null;

  const label = renderPlanCatalogLine("plan-test-funds-menu-label");
  const detail = renderPlanCatalogLine("plan-test-funds-menu-detail", [
    { key: "network", kind: "symbol", value: config.name },
  ]);
  const honesty = renderPlanCatalogLine("plan-test-funds-testnet-honesty");

  return (
    <div className="ff-signin-wallet-section" data-wallet-menu-test-funds="available">
      <div className="ff-signin-wallet-head">
        <strong>{label}</strong>
        <Status label={honesty} kind="warning" />
      </div>
      <p className="small muted">{detail}</p>
      <div className="actions">
        <button
          type="button"
          className="game-btn game-btn-parchment game-btn-sm"
          onClick={onOpenTestFunds}
        >
          <Icon name="sprout" /> {label}
        </button>
      </div>
    </div>
  );
}

/** Routes whose page already leads with a gold Connect wallet, so the header Connect stays secondary there. */
export function pageLeadsWithConnect(route: string): boolean {
  return route === "/" || route === "/connect";
}

function WalletKeyring({
  onOpenConnect,
  onOpenWallet,
  secondary = false,
}: {
  onOpenConnect: () => void;
  onOpenWallet: () => void;
  /** True where the page itself shows the gold Connect wallet, keeping one gold button per screen. */
  secondary?: boolean;
}) {
  const { account } = useFarm();

  if (!account) {
    return (
      <button type="button" className={`game-btn ${secondary ? "game-btn-wood" : "game-btn-gold"} game-btn-hud`} onClick={onOpenConnect}>
        <Icon name="wallet" />
        <span>Connect</span>
      </button>
    );
  }

  return (
    <button type="button" className="game-btn game-btn-parchment game-btn-hud" onClick={onOpenWallet}>
      <Icon name="wallet" />
      <span className="mono">{shortAddress(account)}</span>
    </button>
  );
}

/** Connected-wallet modal rendered at AppShell root so it stacks cleanly above the HUD and primary nav bar. */
function WalletDetailsModal({
  onClose,
  onOpenTestFunds,
}: {
  onClose: () => void;
  onOpenTestFunds: () => void;
}) {
  const { account, config } = useFarm();
  const { chainId } = useConnection();
  const walletConfig = getChainConfig(chainId);
  const { mutate: disconnect } = useDisconnect();
  const { mutate: switchChain } = useSwitchChain();
  const walletSession = useWalletSessionContext();

  if (!account) return null;

  return (
    <Modal
      title="Your wallet"
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            className="game-btn game-btn-wood"
            onClick={() => {
              disconnect();
              onClose();
            }}
          >
            Disconnect
          </button>
          <button type="button" className="game-btn game-btn-gold" onClick={onClose}>
            Done
          </button>
        </>
      }
    >
      <div className="stack">
        <Kv
          rows={[
            ["Owner wallet", <AddressText key="a" config={config} address={account} />],
            ["Viewing network", `${config.name} · chain ${config.id}`],
            ["Wallet network", walletConfig ? `${walletConfig.name} · chain ${walletConfig.id}` : chainId ? `Chain ${chainId}` : "Unknown"],
            ["Vault factory", config.factory ? "Live on this network" : "Not deployed yet"],
            ["Connection", "Browser wallet"],
          ]}
        />
        <WalletDialogSessionSection
          state={walletSession.state}
          onOpenSignIn={() => {
            onClose();
            walletSession.openModal();
          }}
          onSignOut={(everywhere = false) => {
            void walletSession.signOut(everywhere).catch(() => {});
          }}
        />
        <WalletDialogTestFundsSection
          config={config}
          onOpenTestFunds={onOpenTestFunds}
        />
        {config.factory && chainId !== config.id && (
          <button
            type="button"
            className="game-btn game-btn-wood game-btn-sm"
            onClick={() => switchChain({ chainId: config.id as SupportedChainId })}
          >
            Switch wallet to {config.name}
          </button>
        )}
        <Notice>
          Only you can withdraw, allow tokens, change limits or stop an agent.
        </Notice>
      </div>
    </Modal>
  );
}

function ScreenSearch({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const results = findScreens(query);
  return (
    <Modal
      title="Jump to a screen"
      onClose={onClose}
      initialFocus={input}
      footer={<span className="small muted">Use Tab to move through screens. Escape closes this menu.</span>}
    >
      <div className="pf-command-search">
        <Icon name="search" />
        <label className="sr-only" htmlFor="ff-command-input">
          Find a screen
        </label>
        <input
          ref={input}
          type="search"
          id="ff-command-input"
          placeholder="Search agents, templates, pair, vault, permissions, protections, withdraw…"
          autoComplete="off"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && results[0]) {
              router.push(results[0].path);
              onClose();
            }
          }}
        />
      </div>
      <nav className="pf-command-results" aria-label="Matching screens">
        {results.length === 0 && <p className="pf-command-empty">No matching screens. Try “agents”, “templates”, “vault”, “permissions”, or “withdraw”.</p>}
        {results.map((s) => (
          <Link key={s.path} className="pf-command-result" href={s.path} onClick={onClose}>
            <Icon name={s.icon} />
            <span>
              <strong>{s.title}</strong>
              <small>{s.description}</small>
            </span>
          </Link>
        ))}
      </nav>
    </Modal>
  );
}
