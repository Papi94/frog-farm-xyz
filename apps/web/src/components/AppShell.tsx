"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useConnection, useDisconnect, useSwitchChain } from "wagmi";
import { chainConfigs, getChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { configWarnings } from "@/config/env";
import { findScreens, NAV_GROUPS } from "@/config/routes";
import { shortAddress } from "@/lib/format";
import { useLocalStorage } from "@/lib/hooks";
import { Brand } from "./Brand";
import { useFarm } from "./FarmContext";
import { Icon } from "./icons";
import { AddressText, EmptyState, Kv, Modal, Notice } from "./ui";

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [navOpen, setNavOpen] = useState(false);
  const [search, setSearch] = useState(false);
  const [boundary, setBoundary] = useState(false);
  const [compact] = useLocalStorage("frogfarm:pref:compact");
  const [reduceMotion] = useLocalStorage("frogfarm:pref:motion");
  const { config, walletChainId, account } = useFarm();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearch(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    document.body.classList.toggle("compact", compact === "true");
    document.body.classList.toggle("reduce-motion", reduceMotion === "true");
  }, [compact, reduceMotion]);

  const closeNav = useCallback(() => setNavOpen(false), []);
  const closeSearch = useCallback(() => setSearch(false), []);
  const showScreen = config.factory || ["/connect", "/settings", "/farmhands"].includes(pathname);
  const isActive = (path: string, also: string[] = []) => pathname === path || also.includes(pathname);

  return (
    <div className={navOpen ? "nav-open" : undefined}>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <header className="app-topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="icon-button mobile-menu"
            aria-expanded={navOpen}
            aria-label={navOpen ? "Close navigation" : "Open navigation"}
            onClick={() => setNavOpen((v) => !v)}
          >
            <Icon name={navOpen ? "close" : "menu"} />
          </button>
          <Brand />
        </div>
        <div className="topbar-right">
          <button type="button" className="pf-quicknav" aria-label="Find a screen. Command or Control K" onClick={() => setSearch(true)}>
            <Icon name="search" />
            <span>Find a screen</span>
            <kbd>⌘ / Ctrl K</kbd>
          </button>
          <ChainPicker />
          <WalletButton />
        </div>
      </header>
      <div className="app-layout">
        <aside className="sidebar" aria-label="App navigation">
          {navOpen && <ChainPicker />}
          {NAV_GROUPS.map((group) => (
            <div key={group.title}>
              <p className="nav-group-label">{group.title}</p>
              <nav aria-label={group.title}>
                {group.items.filter((item) => config.factory || ["/farm", "/farmhands", "/settings"].includes(item.path)).map((item) => (
                  <Link
                    key={item.path}
                    href={item.path}
                    onClick={closeNav}
                    className={`sidebar-link ${isActive(item.path, item.also) ? "active" : ""}`}
                    aria-current={pathname === item.path ? "page" : undefined}
                  >
                    <Icon name={item.icon} />
                    {item.label}
                  </Link>
                ))}
              </nav>
            </div>
          ))}
          <div className="sidebar-bottom">
            <Icon name="shield" />
            <p>
              <strong>The farmer keeps the keys.</strong>
              <br />
              Your vault enforces the limits on every execution.
            </p>
            <button type="button" className="text-link" onClick={() => setBoundary(true)}>
              View the boundary
            </button>
          </div>
        </aside>
        <main id="main" className="app-main" tabIndex={-1}>
          {configWarnings.length > 0 && (
            <Notice kind="warning">
              <strong>Configuration.</strong> {configWarnings.join(" ")}
            </Notice>
          )}
          {config.factory && account && walletChainId !== undefined && walletChainId !== config.id && (
            <Notice kind="info">Your wallet is on another network. Switch it to {config.name} before signing.</Notice>
          )}
          {showScreen ? <Suspense fallback={<p className="muted">Loading…</p>}>{children}</Suspense> : (
            <EmptyState title={`Not deployed on ${config.name} yet`} description="Choose a testnet to use Frog Farm." />
          )}
          <footer className="app-footer">
            <span>{config.name} · Chain {config.id}</span>
            <span>Frog Farm · UI v0.2</span>
          </footer>
        </main>
      </div>
      {search && <ScreenSearch onClose={closeSearch} />}
      {boundary && (
        <Modal
          title="The fence is on-chain"
          onClose={() => setBoundary(false)}
          footer={
            <button type="button" className="btn btn-primary" onClick={() => setBoundary(false)}>
              Got it
            </button>
          }
        >
          <p>The vault holds your funds. You remain its owner.</p>
          <Kv
            rows={[
              ["Owner only", "Withdraw, enable adapters, whitelist tokens, grant, revoke, and owner execution"],
              ["Operator", "Calls execute for its own active grants, within per-trade caps, budgets, rate limits and expiry"],
              ["Model output", "Untrusted until validated, policy-checked and simulated"],
              ["Enforcement", "The vault checks the grant, the oracle floor and the rate limit at execution"],
            ]}
          />
          <Notice>A confirmed revocation blocks every later execution. It does not undo a transaction that already executed.</Notice>
        </Modal>
      )}
    </div>
  );
}

function ChainPicker() {
  const { config, pickChain } = useFarm();
  const { isConnected } = useConnection();
  const { mutate: switchChain, isPending } = useSwitchChain();
  return (
    <label className="chain-label ff-chain-picker">
      <span className="sr-only">Network</span>
      <span className={`pf-chain-symbol ${(config.id === 8453 || config.id === 84532) ? "pf-chain-base" : ""}`} aria-hidden="true">
        {(config.id === 8453 || config.id === 84532) ? "−" : "H"}
      </span>
      <select
        value={config.id}
        disabled={isPending}
        onChange={(e) => {
          const id = Number(e.target.value);
          pickChain(id);
          if (isConnected && chainConfigs.find((chain) => chain.id === id)?.factory) switchChain({ chainId: id as SupportedChainId });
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

function WalletButton() {
  const { account, config } = useFarm();
  const { chainId } = useConnection();
  const walletConfig = getChainConfig(chainId);
  const { mutate: disconnect } = useDisconnect();
  const { mutate: switchChain } = useSwitchChain();
  const [open, setOpen] = useState(false);
  if (!account) {
    return (
      <Link className="btn btn-secondary" href="/connect">
        <Icon name="wallet" /> Connect wallet
      </Link>
    );
  }
  return (
    <>
      <button type="button" className="btn btn-secondary" onClick={() => setOpen(true)}>
        <Icon name="wallet" /> {shortAddress(account)}
      </button>
      {open && (
        <Modal
          title="Your owner wallet"
          onClose={() => setOpen(false)}
          footer={
            <>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  disconnect();
                  setOpen(false);
                }}
              >
                Disconnect
              </button>
              <button type="button" className="btn btn-primary" onClick={() => setOpen(false)}>
                Done
              </button>
            </>
          }
        >
          <Kv
            rows={[
              ["Owner", <AddressText key="a" config={walletConfig} address={account} />],
              ["Network", walletConfig ? `${walletConfig.name} · chain ${walletConfig.id}` : `Chain ${chainId ?? "unknown"}`],
              ["Connection", "Injected browser wallet"],
            ]}
          />
          {config.factory && chainId !== config.id && (
            <button type="button" className="btn btn-secondary" onClick={() => switchChain({ chainId: config.id as SupportedChainId })}>
              Switch wallet to {config.name}
            </button>
          )}
          <Notice>The owner controls withdrawals, adapters, the token whitelist, grants and revocation. Operators have no access to owner functions.</Notice>
        </Modal>
      )}
    </>
  );
}

function ScreenSearch({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const results = findScreens(query);
  return (
    <Modal title="Find a screen" onClose={onClose} initialFocus={input} footer={<span className="small muted">Use Tab to move through results. Escape closes this window.</span>}>
      <div className="pf-command-search">
        <Icon name="search" />
        <label className="sr-only" htmlFor="ff-command-input">
          Find a screen
        </label>
        <input
          ref={input}
          type="search"
          id="ff-command-input"
          placeholder="Find a screen…"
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
        {results.length === 0 && <p className="pf-command-empty">No matching screens. Try “permissions” or “Farmhands”.</p>}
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
