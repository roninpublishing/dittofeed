import {
  canManageHeldMailboxes,
  heldReasonLabel,
  heldSettingSummary,
  heldStatusLabel,
  heldWaitsForManualAction,
  parseHeldHours,
} from "./heldMailboxState";

const workspaceId = "workspace-a";

describe("held mailbox access", () => {
  it.each([
    ["Admin", true],
    ["WorkspaceManager", true],
    ["Author", false],
    ["Viewer", false],
  ])("limits %s management in Google mode to managers", (role, allowed) => {
    expect(
      canManageHeldMailboxes("google", [{ workspaceId, role }], workspaceId),
    ).toBe(allowed);
  });

  it("ignores roles held in another workspace and denies Google sessions without membership", () => {
    expect(
      canManageHeldMailboxes(
        "google",
        [{ workspaceId: "workspace-b", role: "Admin" }],
        workspaceId,
      ),
    ).toBe(false);
    expect(canManageHeldMailboxes("single-tenant", [], workspaceId)).toBe(true);
  });
});

describe("held mailbox settings", () => {
  it.each([
    ["1", 1],
    ["24", 24],
    [" 720 ", 720],
    ["0", null],
    ["721", null],
    ["1.5", null],
    ["-3", null],
    ["", null],
    ["abc", null],
  ])("parses %j as %j hours", (input, expected) => {
    expect(parseHeldHours(input)).toBe(expected);
  });

  it("resolves a newsletter override over the workspace default, field by field", () => {
    const defaults = { mode: "suppress", afterHours: 48 };
    expect(heldSettingSummary(defaults)).toEqual({
      mode: "suppress",
      afterHours: 48,
    });
    expect(
      heldSettingSummary(defaults, { mode: null, afterHours: 72 }),
    ).toEqual({
      mode: "suppress",
      afterHours: 72,
    });
    expect(
      heldSettingSummary(defaults, { mode: "off", afterHours: null }),
    ).toEqual({ mode: "off", afterHours: 48 });
    expect(heldSettingSummary({})).toEqual({ mode: "off", afterHours: 24 });
  });

  it("labels known receipt states and falls back for unknown values", () => {
    expect(heldStatusLabel("failed")).toBe("Failed");
    expect(heldStatusLabel("unmatched")).toBe("Unmatched");
    expect(heldStatusLabel(undefined)).toBe("Unknown");
    expect(heldReasonLabel("complaint")).toBe("Spam complaint");
    expect(heldReasonLabel("future_reason")).toBe("future_reason");
  });

  it.each([
    ["release", "unsubscribe", true],
    ["release", "group_unsubscribe", true],
    ["release", "complaint", true],
    ["release", "unknown", true],
    ["release", undefined, true],
    ["release", "invalid_mailbox", false],
    ["suppress", "complaint", false],
    ["off", "unsubscribe", false],
  ])(
    "in %s mode a %s hold waits for manual action: %s",
    (mode, reason, waits) => {
      expect(heldWaitsForManualAction(mode, reason)).toBe(waits);
    },
  );
});
