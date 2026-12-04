import { describe, expect, it } from "vitest";
import { ownerDialogLockState } from "./OwnerTxDialog";

describe("ownerDialogLockState unconfirmed broadcast protection", () => {
  it("locks close while in flight when keepOpenWhileBusy is true", () => {
    expect(
      ownerDialogLockState({ phase: "in-flight", busy: true, keepOpenWhileBusy: true, unconfirmedAck: false }),
    ).toEqual({
      closeDisabled: true,
      requiresExplicitReset: false,
      canStartOver: false,
    });
  });

  it("keeps the dialog locked after an unconfirmed broadcast until explicit reset acknowledgement", () => {
    const locked = ownerDialogLockState({
      phase: "unconfirmed",
      busy: false,
      keepOpenWhileBusy: true,
      unconfirmedAck: false,
    });
    expect(locked.closeDisabled).toBe(true);
    expect(locked.requiresExplicitReset).toBe(true);
    expect(locked.canStartOver).toBe(false);

    const unlocked = ownerDialogLockState({
      phase: "unconfirmed",
      busy: false,
      keepOpenWhileBusy: true,
      unconfirmedAck: true,
    });
    expect(unlocked.closeDisabled).toBe(false);
    expect(unlocked.requiresExplicitReset).toBe(true);
    expect(unlocked.canStartOver).toBe(true);
  });

  it("allows normal close once confirmed or reverted", () => {
    expect(
      ownerDialogLockState({ phase: "confirmed", busy: false, keepOpenWhileBusy: true, unconfirmedAck: false }),
    ).toEqual({
      closeDisabled: false,
      requiresExplicitReset: false,
      canStartOver: false,
    });
    expect(
      ownerDialogLockState({ phase: "reverted", busy: false, keepOpenWhileBusy: true, unconfirmedAck: false }),
    ).toEqual({
      closeDisabled: false,
      requiresExplicitReset: false,
      canStartOver: false,
    });
  });
});
