import {
  EmailContentsType,
  EmailTemplateResource,
} from "isomorphic-lib/src/types";
import path from "path";

export function emailTemplateFiles({
  templateDir,
  definition,
}: {
  templateDir: string;
  definition: EmailTemplateResource;
}): { path: string; contents: string }[] {
  const bodyContents: string =
    definition.emailContentsType !== EmailContentsType.LowCode &&
    typeof definition.body === "string"
      ? definition.body
      : JSON.stringify(definition.body);

  const files = [
    {
      path: path.join(templateDir, "body.liquid.html"),
      contents: bodyContents,
    },
    {
      path: path.join(templateDir, "subject.liquid.html"),
      contents: definition.subject,
    },
    {
      path: path.join(templateDir, "from.liquid.html"),
      contents: definition.from,
    },
  ];
  if (definition.replyTo) {
    files.push({
      path: path.join(templateDir, "reply-to.liquid.html"),
      contents: definition.replyTo,
    });
  }
  if (definition.previewText) {
    files.push({
      path: path.join(templateDir, "preview-text.liquid.html"),
      contents: definition.previewText,
    });
  }
  return files;
}
