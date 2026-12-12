import { defaultEmailoContent, emptyEmailoContent } from "emailo";
import { defaultEmailBody } from "isomorphic-lib/src/email";
import {
  ChannelType,
  EmailContentsType,
  EmailTemplateResource,
} from "isomorphic-lib/src/types";

import {
  isUntouchedDefaultEmail,
  shouldConfirmModeSwitch,
} from "./emailEditorMode";

const base = {
  type: ChannelType.Email,
  from: "news@ronin.test",
  subject: "Subject",
} as const;

const codeDefault: EmailTemplateResource = {
  ...base,
  emailContentsType: EmailContentsType.Code,
  body: defaultEmailBody,
};

const lowCodeDefault: EmailTemplateResource = {
  ...base,
  emailContentsType: EmailContentsType.LowCode,
  body: defaultEmailoContent,
};

describe("isUntouchedDefaultEmail", () => {
  it("treats default bodies as untouched", () => {
    expect(isUntouchedDefaultEmail(codeDefault)).toBe(true);
    expect(isUntouchedDefaultEmail(lowCodeDefault)).toBe(true);
    expect(
      isUntouchedDefaultEmail({ ...lowCodeDefault, body: emptyEmailoContent }),
    ).toBe(true);
    expect(isUntouchedDefaultEmail(null)).toBe(true);
  });

  it("treats edited bodies and preview text as touched", () => {
    expect(
      isUntouchedDefaultEmail({ ...codeDefault, body: "<p>Edited</p>" }),
    ).toBe(false);
    expect(
      isUntouchedDefaultEmail({
        ...lowCodeDefault,
        body: {
          type: "doc",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "Edited" }] },
          ],
        },
      }),
    ).toBe(false);
    expect(
      isUntouchedDefaultEmail({ ...codeDefault, previewText: "Teaser" }),
    ).toBe(false);
  });
});

describe("shouldConfirmModeSwitch", () => {
  it("asks only when switching away from a touched body", () => {
    const touched = { ...codeDefault, body: "<p>Edited</p>" };
    expect(
      shouldConfirmModeSwitch({
        definition: touched,
        currentMode: EmailContentsType.Code,
        nextMode: EmailContentsType.LowCode,
      }),
    ).toBe(true);
    expect(
      shouldConfirmModeSwitch({
        definition: codeDefault,
        currentMode: EmailContentsType.Code,
        nextMode: EmailContentsType.LowCode,
      }),
    ).toBe(false);
  });

  it("never asks for the same mode or a cleared selection", () => {
    const touched = { ...codeDefault, body: "<p>Edited</p>" };
    expect(
      shouldConfirmModeSwitch({
        definition: touched,
        currentMode: EmailContentsType.Code,
        nextMode: EmailContentsType.Code,
      }),
    ).toBe(false);
    expect(
      shouldConfirmModeSwitch({
        definition: touched,
        currentMode: EmailContentsType.Code,
        nextMode: null,
      }),
    ).toBe(false);
  });
});
