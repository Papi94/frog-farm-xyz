import { describe, expect, it } from "vitest";
import { dialogTabTarget } from "./dialogFocus";

describe("dialog keyboard focus", () => {
  const stops = ["close", "preview", "sign"];
  it("wraps Tab and Shift+Tab at the ends, including from the initial container", () => {
    expect(dialogTabTarget(stops, "sign", "dialog", true, false)).toBe("close");
    expect(dialogTabTarget(stops, "close", "dialog", true, true)).toBe("sign");
    expect(dialogTabTarget(stops, "dialog", "dialog", true, true)).toBe("sign");
    expect(dialogTabTarget(stops, "preview", "dialog", true, false)).toBeUndefined();
  });
  it("recovers when an asynchronously disabled control leaves focus outside", () => {
    expect(dialogTabTarget(stops, "body", "dialog", false, false)).toBe("close");
    expect(dialogTabTarget(stops, "body", "dialog", false, true)).toBe("sign");
    expect(dialogTabTarget([], "body", "dialog", false, false)).toBeUndefined();
  });
});
