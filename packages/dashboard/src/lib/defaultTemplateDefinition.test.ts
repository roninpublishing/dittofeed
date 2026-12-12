import {
  ChannelType,
  EmailContentsType,
  EmailTemplateResource,
} from "isomorphic-lib/src/types";

import { getDefaultMessageTemplateDefinition } from "./defaultTemplateDefinition";

function emailDefinition(
  contentsType: EmailContentsType,
  fromAddress?: string | null,
): EmailTemplateResource {
  const definition = getDefaultMessageTemplateDefinition(
    ChannelType.Email,
    contentsType,
    undefined,
    fromAddress,
  );
  if (definition.type !== ChannelType.Email) {
    throw new Error("Expected an email definition");
  }
  return definition;
}

describe("getDefaultMessageTemplateDefinition default From", () => {
  it.each([EmailContentsType.Code, EmailContentsType.LowCode])(
    "prefills the configured address for %s templates",
    (contentsType) => {
      expect(
        emailDefinition(contentsType, "Ronin <news@ronin.test>").from,
      ).toBe("Ronin <news@ronin.test>");
    },
  );

  it.each([undefined, null, "", "   "])(
    "keeps the stock sender for %p",
    (fromAddress) => {
      expect(emailDefinition(EmailContentsType.Code, fromAddress).from).toBe(
        '{{ user.accountManager | default: "hello@company.com"}}',
      );
    },
  );
});
