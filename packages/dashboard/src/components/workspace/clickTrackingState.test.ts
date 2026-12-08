import { clickSettingSummary, isClickMode } from "./clickTrackingState";

describe("click tracking settings", () => {
  it.each([
    ["off", true],
    ["provider", true],
    [null, false],
    ["inherit", false],
    [undefined, false],
  ])("treats %j as a mode: %j", (value, expected) => {
    expect(isClickMode(value)).toBe(expected);
  });

  it("resolves a newsletter override over the workspace mode and keeps the legacy null", () => {
    expect(clickSettingSummary({ mode: "provider" })).toBe("provider");
    expect(clickSettingSummary({ mode: "provider" }, { mode: "off" })).toBe(
      "off",
    );
    expect(clickSettingSummary({ mode: "off" }, { mode: null })).toBe("off");
    expect(clickSettingSummary({ mode: null }, { mode: null })).toBeNull();
    expect(clickSettingSummary({})).toBeNull();
  });
});
