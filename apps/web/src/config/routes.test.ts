import { describe, expect, it } from "vitest";
import { findScreens, SCREENS } from "./routes";

describe("screen search", () => {
  it("puts the main Permissions screen first without hiding revocation", () => {
    const results = findScreens("  PERMISSIONS  ", SCREENS);
    expect(results[0]?.path).toBe("/permissions");
    expect(results.some(({ path }) => path === "/revoke")).toBe(true);
  });
});
