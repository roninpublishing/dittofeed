import {
  historyActionLabel,
  historyActorLabel,
  historyTargetLabel,
  historyValues,
} from "./publisherHistoryState";

describe("publisher history labels", () => {
  it("names known actions and falls back to the stored action", () => {
    expect(historyActionLabel("held_mailbox.auto_suppress")).toBe(
      "Automatically suppressed held mailbox",
    );
    expect(historyActionLabel("routing.update")).toBe("routing.update");
    expect(historyActionLabel(undefined)).toBe("Unknown");
  });

  it("shortens member and key actors and names the automatic actor", () => {
    expect(historyActorLabel("member:1234567890abcdef")).toBe(
      "Member 12345678",
    );
    expect(historyActorLabel("api-key:abcdef1234567890")).toBe(
      "API key abcdef12",
    );
    expect(historyActorLabel("automatic")).toBe("Automatic");
    expect(historyActorLabel(null)).toBe("Unknown");
  });

  it("describes targets without exposing a full workspace default id", () => {
    expect(
      historyTargetLabel({
        targetType: "publisher_held_mailbox_settings",
        targetId: "11111111-2222-3333-4444-555555555555",
      }),
    ).toBe("Workspace default");
    expect(
      historyTargetLabel({
        targetType: "held_mailbox_receipt",
        targetId: "11111111-2222-3333-4444-555555555555",
      }),
    ).toBe("Held mailbox receipt 11111111");
  });

  it("formats previous and next values, showing null as inherited", () => {
    expect(historyValues({ mode: null, afterHours: 72 })).toBe(
      "mode: inherit, afterHours: 72",
    );
    expect(historyValues(null)).toBe("None");
    expect(historyValues({})).toBe("None");
  });
});
