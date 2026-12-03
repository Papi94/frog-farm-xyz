import { describe, expect, it } from "vitest";
import { windowProgress } from "./windowProgress";

describe("windowProgress", () => {
  it("uses elapsed window time independently of execution count", () => {
    expect(windowProgress(850n, 1_000n, 600)).toBe(75);
  });

  it("handles unopened windows, absent duration and clock bounds", () => {
    expect(windowProgress(850n, 0n, 600)).toBeUndefined();
    expect(windowProgress(850n, 1_000n, 0)).toBeUndefined();
    expect(windowProgress(399n, 1_000n, 600)).toBe(0);
    expect(windowProgress(1_001n, 1_000n, 600)).toBe(100);
  });
});
