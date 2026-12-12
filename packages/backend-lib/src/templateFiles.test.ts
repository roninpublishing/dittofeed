import {
  ChannelType,
  EmailContentsType,
  EmailTemplateResource,
} from "isomorphic-lib/src/types";
import path from "path";

import { emailTemplateFiles } from "./templateFiles";

const base = {
  type: ChannelType.Email,
  emailContentsType: EmailContentsType.Code,
  from: "owner@example.test",
  subject: "Subject",
  body: "Hello",
} satisfies EmailTemplateResource;

function names(definition: EmailTemplateResource): string[] {
  return emailTemplateFiles({ templateDir: "dir", definition }).map((f) =>
    path.basename(f.path),
  );
}

describe("emailTemplateFiles", () => {
  it("writes preview text next to the subject file", () => {
    const files = emailTemplateFiles({
      templateDir: "dir",
      definition: { ...base, previewText: "Preview {{ user.name }}" },
    });
    expect(files).toContainEqual({
      path: path.join("dir", "preview-text.liquid.html"),
      contents: "Preview {{ user.name }}",
    });
    expect(files).toContainEqual({
      path: path.join("dir", "subject.liquid.html"),
      contents: "Subject",
    });
  });

  it.each([undefined, ""])("omits empty preview text (%p)", (previewText) => {
    expect(names({ ...base, previewText })).toEqual([
      "body.liquid.html",
      "subject.liquid.html",
      "from.liquid.html",
    ]);
  });

  it("writes a Code body as plain HTML", () => {
    const html = '<p class="a">Hello "there"</p>';
    const files = emailTemplateFiles({
      templateDir: "dir",
      definition: { ...base, body: html },
    });
    expect(files).toContainEqual({
      path: path.join("dir", "body.liquid.html"),
      contents: html,
    });
  });

  it("writes a Code body without a stored contents type as plain HTML", () => {
    const { emailContentsType, ...legacy } = base;
    const files = emailTemplateFiles({
      templateDir: "dir",
      definition: { ...legacy, body: "<p>Legacy</p>" },
    });
    expect(emailContentsType).toBe(EmailContentsType.Code);
    expect(files).toContainEqual({
      path: path.join("dir", "body.liquid.html"),
      contents: "<p>Legacy</p>",
    });
  });

  it("writes a Low Code body as JSON", () => {
    const body = { type: "doc", content: [{ type: "paragraph" }] };
    const files = emailTemplateFiles({
      templateDir: "dir",
      definition: {
        type: ChannelType.Email,
        emailContentsType: EmailContentsType.LowCode,
        from: base.from,
        subject: base.subject,
        body,
      },
    });
    expect(files).toContainEqual({
      path: path.join("dir", "body.liquid.html"),
      contents: JSON.stringify(body),
    });
  });
});
