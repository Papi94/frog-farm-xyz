import { describe, expect, it } from "vitest";
import { findScreens, SCREENS } from "./routes";

describe("screen search", () => {
  it("finds the hire form as Hire, and permission searches still reach it and revocation", () => {
    expect(findScreens("  HIRE  ", SCREENS)[0]?.path).toBe("/permissions");
    const results = findScreens("  PERMISSIONS  ", SCREENS);
    expect(results.some(({ path }) => path === "/permissions")).toBe(true);
    expect(results.some(({ path }) => path === "/revoke")).toBe(true);
  });
});
