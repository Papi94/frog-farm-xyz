"use client";

import { useEffect, useRef, useState } from "react";

export const TURNSTILE_SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
export const TURNSTILE_DRIP_ACTION = "drip";

interface TurnstileApi {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      action?: string;
      theme?: "light" | "dark" | "auto";
      size?: "normal" | "compact" | "flexible";
      callback?: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: () => void;
    },
  ) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let scriptPromise: Promise<TurnstileApi> | undefined;

/** Loads the official Cloudflare Turnstile script on demand when the drip card mounts. Zero npm dependencies. */
function loadTurnstileScript(): Promise<TurnstileApi> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Turnstile runs only in the browser."));
  }
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (scriptPromise) return scriptPromise;

  scriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SCRIPT_URL}"]`);
    const finish = () => {
      if (window.turnstile) {
        resolve(window.turnstile);
      } else {
        scriptPromise = undefined;
        reject(new Error("Verification check did not initialize."));
      }
    };
    const fail = () => {
      scriptPromise = undefined;
      reject(new Error("Could not load the verification check."));
    };

    if (existing) {
      if (window.turnstile) {
        resolve(window.turnstile);
        return;
      }
      existing.addEventListener("load", finish, { once: true });
      existing.addEventListener("error", fail, { once: true });
      return;
    }

    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT_URL;
    script.async = true;
    script.defer = true;
    script.addEventListener("load", finish, { once: true });
    script.addEventListener("error", fail, { once: true });
    document.head.appendChild(script);
  });

  return scriptPromise;
}

export interface TurnstileWidgetProps {
  siteKey: string;
  /** Turnstile action verified by the drip service (defaults to "drip"). */
  action?: string;
  /** Increment to reset the widget after a completed or failed submission. */
  resetNonce?: number;
  onToken: (token: string | undefined) => void;
}

/**
 * Lazy Cloudflare Turnstile verification widget.
 * Injects the official Turnstile script only when mounted, passes `action: "drip"` and `data-action="drip"`,
 * and cleans up its widget on unmount.
 */
export function TurnstileWidget({
  siteKey,
  action = TURNSTILE_DRIP_ACTION,
  resetNonce = 0,
  onToken,
}: TurnstileWidgetProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | undefined>(undefined);
  const onTokenRef = useRef(onToken);

  const [loadError, setLoadError] = useState<string>();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    onTokenRef.current = onToken;
  }, [onToken]);

  useEffect(() => {
    let active = true;
    loadTurnstileScript()
      .then((api) => {
        if (!active || !containerRef.current) return;
        setLoadError(undefined);
        const widgetId = api.render(containerRef.current, {
          sitekey: siteKey,
          action,
          theme: "light",
          callback: (token) => {
            onTokenRef.current(token);
          },
          "expired-callback": () => {
            onTokenRef.current(undefined);
          },
          "error-callback": () => {
            onTokenRef.current(undefined);
            setLoadError("Verification check could not complete. Refresh or try again.");
          },
        });
        widgetIdRef.current = widgetId;
        setReady(true);
      })
      .catch(() => {
        if (!active) return;
        onTokenRef.current(undefined);
        setLoadError("Could not load the verification check. Allow challenges.cloudflare.com and reload.");
      });

    return () => {
      active = false;
      const widgetId = widgetIdRef.current;
      widgetIdRef.current = undefined;
      if (widgetId && typeof window !== "undefined" && window.turnstile) {
        try {
          window.turnstile.remove(widgetId);
        } catch {
          // Ignore teardown errors if the container was already detached.
        }
      }
    };
  }, [siteKey, action]);

  useEffect(() => {
    if (resetNonce === 0) return;
    const widgetId = widgetIdRef.current;
    if (widgetId && typeof window !== "undefined" && window.turnstile) {
      try {
        window.turnstile.reset(widgetId);
      } catch {
        // Ignore reset errors while unmounting.
      }
    }
  }, [resetNonce]);

  return (
    <div className="faucet-turnstile" data-turnstile-ready={ready ? "true" : "false"}>
      <div ref={containerRef} data-action={action} />
      {!ready && !loadError && <p className="small muted">Loading verification check…</p>}
      {loadError && <p className="barn-disabled-reason">{loadError}</p>}
    </div>
  );
}
