import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";
import { normalizeRoutePath } from "@/components/AppShell";

describe("Cloudflare static export configuration", () => {
  it("configures Next.js for full static export with trailingSlash and unoptimized images", () => {
    expect(nextConfig.output).toBe("export");
    expect(nextConfig.trailingSlash).toBe(true);
    expect(nextConfig.images?.unoptimized).toBe(true);
  });

  it("ships Cloudflare _headers with core security headers", () => {
    const headersPath = fileURLToPath(new URL("../../public/_headers", import.meta.url));
    const content = readFileSync(headersPath, "utf8");
    expect(content).toContain("X-Frame-Options: DENY");
    expect(content).toContain("X-Content-Type-Options: nosniff");
    expect(content).toContain("Referrer-Policy: strict-origin-when-cross-origin");
    expect(content).toContain("Permissions-Policy:");
    expect(content).toContain("Content-Security-Policy:");
    expect(content).toContain("frame-ancestors 'none'");
    expect(content).not.toContain("'unsafe-eval'");
  });

  it("allows only the Cloudflare Web Analytics beacon beyond the existing sources", () => {
    const content = readFileSync(fileURLToPath(new URL("../../public/_headers", import.meta.url)), "utf8");
    const csp = content.match(/Content-Security-Policy: (.*)/)![1];
    const directive = (name: string) => csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `))!;
    expect(directive("script-src")).toBe("script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com https://static.cloudflareinsights.com");
    expect(directive("connect-src")).toContain("https://cloudflareinsights.com");
    expect(directive("default-src")).toBe("default-src 'self'");
  });

  it("normalizes trailing-slash route paths cleanly for AppShell active checks", () => {
    expect(normalizeRoutePath("/")).toBe("/");
    expect(normalizeRoutePath(null)).toBe("/");
    expect(normalizeRoutePath("/farm")).toBe("/farm");
    expect(normalizeRoutePath("/farm/")).toBe("/farm");
    expect(normalizeRoutePath("/permissions/")).toBe("/permissions");
    expect(normalizeRoutePath("/vault/")).toBe("/vault");
  });
});
