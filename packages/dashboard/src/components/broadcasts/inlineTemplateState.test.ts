import { planInlineTemplate } from "./inlineTemplateState";

describe("planInlineTemplate", () => {
  it("does nothing once the inline template is attached", () => {
    expect(
      planInlineTemplate({
        isAttached: true,
        lookupSettled: true,
        inlineTemplateExists: false,
      }),
    ).toBe("none");
  });

  it("waits for the lookup before deciding", () => {
    expect(
      planInlineTemplate({
        isAttached: false,
        lookupSettled: false,
        inlineTemplateExists: false,
      }),
    ).toBe("wait");
  });

  it("reuses an existing inline template instead of overwriting it", () => {
    expect(
      planInlineTemplate({
        isAttached: false,
        lookupSettled: true,
        inlineTemplateExists: true,
      }),
    ).toBe("reuse");
  });

  it("creates the default only when no inline template exists", () => {
    expect(
      planInlineTemplate({
        isAttached: false,
        lookupSettled: true,
        inlineTemplateExists: false,
      }),
    ).toBe("create");
  });
});
